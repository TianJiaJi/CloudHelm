import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { SFTPWrapper, Stats } from 'ssh2';

/** Shared streaming upload used by manual SFTP and (v1.5) subagent
 *  push_artifact: chunked writes into an exclusive temporary file, SFTP v3
 *  create-only rename, refuse existing targets, activity-checked throughout,
 *  sha256 computed while streaming and verified against an optional pre-hash
 *  before the rename — no artificial size ceiling. */

export type StreamingUploadStatus =
  | 'uploaded' | 'exists' | 'local-file-error' | 'permission-denied' | 'unconfirmed' | 'hash-mismatch' | 'claim-rejected';

export interface StreamingUploadResult {
  status: StreamingUploadStatus;
  bytes: number;
  sha256?: string;
}

export const REMOTE_CONTROLS = /[\u0000-\u001f\u007f]/u;

export function call<T>(invoke: (callback: (error: Error | undefined | null, result: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => invoke((error, result) => error ? reject(error) : resolve(result)));
}
export function done(invoke: (callback: (error: Error | undefined | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => invoke((error) => error ? reject(error) : resolve()));
}
export function hasCode(error: unknown, code: number): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === code;
}

export async function lstatRemote(sftp: SFTPWrapper, entry: string): Promise<Stats | undefined> {
  try { return await call<Stats>((cb) => sftp.lstat(entry, cb)); }
  catch (error) { if (hasCode(error, 2)) return undefined; throw error; }
}

/** Canonicalize and validate a remote directory; throws unless it resolves to
 *  an existing plain directory on the current connection. */
export async function canonicalDirectory(sftp: SFTPWrapper, directory: string, check: () => void): Promise<string> {
  if (!directory || directory.length > 4096 || REMOTE_CONTROLS.test(directory)) throw new Error('无效的远程目录');
  check();
  const canonical = await call<string>((cb) => sftp.realpath(directory, cb));
  if (!path.posix.isAbsolute(canonical) || path.posix.normalize(canonical) !== canonical || REMOTE_CONTROLS.test(canonical)) throw new Error('无法确认远程目录');
  check();
  if (!(await lstatRemote(sftp, canonical))?.isDirectory()) throw new Error('目标不是可用的远程目录');
  check();
  return canonical;
}

export interface LocalUploadSource {
  file: FileHandle;
  size: number;
  mtime: number;
  ctime: number;
}

/** Open the local source without following symlinks and pin its identity; the
 *  transfer re-checks before commit. No size cap: the disk is the only limit. */
export async function openLocalUploadSource(source: string): Promise<LocalUploadSource> {
  const prior = await lstat(source);
  if (!prior.isFile()) throw new Error('Unsupported local file');
  const file = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = await file.stat();
    if (!current.isFile() || current.dev !== prior.dev || current.ino !== prior.ino) throw new Error('Local file changed');
    return { file, size: current.size, mtime: current.mtimeMs, ctime: current.ctimeMs };
  } catch (error) { await file.close().catch(() => undefined); throw error; }
}

async function stage(sftp: SFTPWrapper, handle: Buffer, source: LocalUploadSource, check: () => void, touch: () => void): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  let offset = 0;
  for (; offset < source.size;) {
    check();
    const { bytesRead } = await source.file.read(buffer, 0, Math.min(buffer.length, source.size - offset), offset);
    if (bytesRead <= 0) throw new Error('Local file changed');
    check();
    await done((cb) => sftp.write(handle, buffer, 0, bytesRead, offset, cb));
    touch();
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  const current = await source.file.stat();
  if (current.size !== source.size || current.mtimeMs !== source.mtime || current.ctimeMs !== source.ctime) throw new Error('Local file changed');
  return { bytes: offset, sha256: hash.digest('hex') };
}

export interface StreamSftpUploadOptions {
  localPath: string;
  /** Canonical remote directory; re-verified before staging and rename. */
  directory: string;
  /** Remote file name inside the directory. */
  name: string;
  /** Liveness/identity guard; throwing aborts the transfer. */
  check: () => void;
  /** Activity-timeout reset, called after every successful chunk. */
  touch: () => void;
  /** Optional pre-hash (approval-time); a streamed mismatch aborts before rename. */
  expectedSha256?: string;
  /** Optional single-use dispatch claim, checked once right before the
   * create-only rename; a false return aborts without touching the target. */
  beforeCommit?: () => boolean;
}

/** Stream one local file into a remote directory. Never overwrites: the
 *  destination is created exclusively via a temporary file and a create-only
 *  rename. `check`/`touch` keep the transfer bound to the caller's authority
 *  and activity window. */
export async function streamSftpUpload(sftp: SFTPWrapper, options: StreamSftpUploadOptions): Promise<StreamingUploadResult> {
  const { localPath, directory, name, check, touch, expectedSha256 } = options;
  if (await canonicalDirectory(sftp, directory, check) !== directory) throw new Error('上传目标目录已变化');
  const destination = path.posix.join(directory, name);
  if (await lstatRemote(sftp, destination)) return { status: 'exists', bytes: 0 };
  const source = await openLocalUploadSource(localPath).catch(() => undefined);
  if (!source) return { status: 'local-file-error', bytes: 0 };
  const temporary = path.posix.join(directory, `.cloudhelm-upload-${randomUUID()}`);
  let owned = false;
  let handle: Buffer | undefined;
  try {
    check();
    handle = await call<Buffer>((cb) => sftp.open(temporary, 'wx', { mode: 0o600 }, cb));
    owned = true;
    const staged = await stage(sftp, handle, source, check, touch);
    touch();
    if (expectedSha256 !== undefined && staged.sha256 !== expectedSha256) return { status: 'hash-mismatch', bytes: staged.bytes, sha256: staged.sha256 };
    check();
    await done((cb) => sftp.close(handle!, cb));
    handle = undefined;
    if (await canonicalDirectory(sftp, directory, check) !== directory) throw new Error('上传目标目录已变化');
    if (await lstatRemote(sftp, destination)) return { status: 'exists', bytes: staged.bytes };
    // SFTP v3 rename is create-only. Never fall back to the overwrite extension.
    // The optional claim is the single dispatch boundary: it is consumed only
    // here, so consumption attests the one remote mutation.
    check();
    if (options.beforeCommit && !options.beforeCommit()) return { status: 'claim-rejected', bytes: staged.bytes, sha256: staged.sha256 };
    check();
    await done((cb) => sftp.rename(temporary, destination, cb));
    owned = false;
    return { status: 'uploaded', bytes: staged.bytes, sha256: staged.sha256 };
  } catch (error) {
    if (hasCode(error, 3)) return { status: 'permission-denied', bytes: 0 };
    throw error;
  } finally {
    await source.file.close().catch(() => undefined);
    try {
      check();
      if ((owned || handle) && await canonicalDirectory(sftp, directory, check) === directory) {
        if (handle) await done((cb) => sftp.close(handle!, cb)).catch(() => undefined);
        check();
        if (owned) await done((cb) => sftp.unlink(temporary, cb)).catch(() => undefined);
      }
    } catch { /* Lost authority: do not touch an uncertain target or replay. */ }
  }
}
