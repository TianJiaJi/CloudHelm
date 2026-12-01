import type { Client, SFTPWrapper } from 'ssh2';

function endChannel(channel?: SFTPWrapper): void {
  try { channel?.end(); } catch { /* Local authority stays revoked even if shutdown fails. */ }
}

/** Each SFTP action owns a channel, not the SSH connection. Expiry revokes all later I/O. */
export async function withSftpSession<T>(client: Pick<Client, 'sftp'>,
  action: (sftp: SFTPWrapper, assertActive: () => void, touch?: () => void) => Promise<T>,
  options: { signal?: AbortSignal; isCurrent?: () => boolean; timeoutMs?: number; activityTimeoutMs?: number } = {}): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid SFTP deadline');
  if (options.activityTimeoutMs !== undefined
    && (!Number.isSafeInteger(options.activityTimeoutMs) || options.activityTimeoutMs <= 0)) throw new Error('Invalid SFTP activity deadline');
  options.signal?.throwIfAborted();
  let closed = false, channel: SFTPWrapper | undefined;
  const assertActive = () => {
    if (closed || options.signal?.aborted) throw new Error('SFTP operation is no longer active');
    if (options.isCurrent && !options.isCurrent()) throw new Error('SFTP connection changed');
  };
  let rejectLifetime!: (error: Error) => void;
  const lifetime = new Promise<never>((_resolve, reject) => { rejectLifetime = reject; });
  const stop = (error: Error) => {
    if (closed) return;
    closed = true; rejectLifetime(error);
  };
  const abort = () => stop(new Error('SFTP operation canceled'));
  options.signal?.addEventListener('abort', abort, { once: true });
  // Fixed-deadline mode bounds the whole action; activity mode only fails after
  // the given span without a successful chunk, letting unbounded transfers run
  // as long as the link keeps making progress.
  let timer: NodeJS.Timeout | undefined = options.activityTimeoutMs === undefined
    ? setTimeout(() => stop(new Error('SFTP operation deadline exceeded')), timeoutMs)
    : setTimeout(() => stop(new Error('SFTP transfer stalled: no progress within the activity window')), options.activityTimeoutMs);
  timer.unref();
  const touch = () => {
    if (closed || options.activityTimeoutMs === undefined || !timer) return;
    clearTimeout(timer);
    timer = setTimeout(() => stop(new Error('SFTP transfer stalled: no progress within the activity window')), options.activityTimeoutMs);
    timer.unref();
  };
  const work = (async () => {
    assertActive();
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      let received = false;
      client.sftp((error, instance) => {
        if (received || closed) { endChannel(instance); if (!received) reject(new Error('SFTP channel opened after expiry')); return; }
        received = true;
        if (error) { reject(error); return; }
        channel = instance;
        // Retain the error handler through channel shutdown so a late transport error
        // cannot become an unhandled EventEmitter error after local cancellation.
        instance.on('error', (failure: Error) => stop(failure));
        instance.once('close', () => stop(new Error('SFTP channel closed')));
        resolve(instance);
      });
    });
    assertActive();
    return action(sftp, assertActive, touch);
  })();
  try { return await Promise.race([work, lifetime]); }
  finally {
    closed = true;
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    endChannel(channel);
  }
}
