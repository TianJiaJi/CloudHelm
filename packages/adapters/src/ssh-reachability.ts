import { createHash } from 'node:crypto';
import type { SshConnectionSettings } from '@cloudhelm/core';
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2';
import { openSshProxy } from './ssh-proxy.js';

interface ProbeTarget { address: string; port: number; fingerprint?: string; connection?: SshConnectionSettings }
export type ProbeKeyState = 'unknown' | 'matched' | 'changed';

/** Complete SSH key exchange but reject the key before any user authentication. Never returns a live connection. */
export async function probeSshHandshake(target: ProbeTarget, forwarded: ClientChannel | undefined,
  proxyPassword: string | undefined, signal: AbortSignal): Promise<ProbeKeyState> {
  signal.throwIfAborted();
  const proxy = !forwarded && target.connection?.proxy?.enabled
    ? await openSshProxy(target.connection.proxy, target.address, target.port, proxyPassword, target.connection.timeoutMs, signal) : undefined;
  return new Promise((resolve, reject) => {
    const client = new Client();
    let observed: ProbeKeyState | undefined;
    let settled = false;
    const finish = (error: Error): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      client.end(); proxy?.destroy();
      if (observed) resolve(observed); else reject(error);
    };
    const abort = () => finish(new Error('SSH connection timed out'));
    client.on('error', finish);
    client.once('close', () => finish(new Error('SSH connection closed before key exchange')));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { abort(); return; }
    const config: ConnectConfig = {
      host: target.address, port: target.port, sock: forwarded ?? proxy, username: 'cloudhelm-probe',
      readyTimeout: target.connection?.timeoutMs ?? 15_000,
      algorithms: target.connection?.algorithms ? { serverHostKey: target.connection.algorithms.hostKey,
        cipher: target.connection.algorithms.cipher, kex: target.connection.algorithms.kex } as ConnectConfig['algorithms'] : undefined,
      hostVerifier(key: Buffer) {
        const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/u, '')}`;
        observed = target.fingerprint ? (target.fingerprint === fingerprint ? 'matched' : 'changed') : 'unknown';
        return false;
      }
    };
    try { client.connect(config); }
    catch (error) { finish(error instanceof Error ? error : new Error('SSH connection failed')); }
  });
}
