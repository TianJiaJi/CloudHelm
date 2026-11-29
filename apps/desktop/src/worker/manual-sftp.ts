import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { SFTPWrapper, Stats } from 'ssh2';
import type { SshTransport } from '@cloudhelm/adapters';
import type { ManualSftpUploadFile, ManualSftpUploadResult } from '@cloudhelm/contracts';
import type { ManualSftpTarget } from '@cloudhelm/contracts/runtime';

type TransferTransport = Pick<SshTransport, 'connectionId' | 'matchesConnection' | 'withSftpSession'>;
const TRANSFER_TIME = 9 * 60_000;
const MAX_FILE_BYTES = 1024 ** 3;
const CONTROLS = /[\u0000-\u001f\u007f]/u;

function call<T>(invoke: (callback: (error: Error | undefined | null, result: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => invoke((error, result) => error ? reject(error) : resolve(result)));
}
function done(invoke: (callback: (error: Error | undefined | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => invoke((error) => error ? reject(error) : resolve()));
}
function hasCode(error: unknown, code: number): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === code;
}
async function lstatRemote(sftp: SFTPWrapper, entry: string): Promise<Stats | undefined> {
  try { return await call<Stats>((cb) => sftp.lstat(entry, cb)); }
  catch (error) { if (hasCode(error, 2)) return undefined; throw error; }
}
async function canonicalDirectory(sftp: SFTPWrapper, directory: string, check: () => void): Promise<string> {
  if (!directory || directory.length > 4096 || CONTROLS.test(directory)) throw new Error('无效的远程目录');
  check();
  const canonical = await call<string>((cb) => sftp.realpath(directory, cb));
  if (!path.posix.isAbsolute(canonical) || path.posix.normalize(canonical) !== canonical || CONTROLS.test(canonical)) throw new Error('无法确认远程目录');
  check();
  if (!(await lstatRemote(sftp, canonical))?.isDirectory()) throw new Error('目标不是可用的远程目录');
  check();
  return canonical;
}
function verify(ssh: TransferTransport, target: ManualSftpTarget): void {
  if (!ssh.matchesConnection(target.hostId, target.loginAs, target.connectionId)) throw new Error('SSH 连接或登录账户已变化，请重新选择上传目标');
}

export async function prepareManualSftp(ssh: TransferTransport, hostId: string, loginAs: string, directory: string): Promise<ManualSftpTarget> {
  const connectionId = ssh.connectionId(hostId);
  if (!connectionId) throw new Error('请先正式连接此 SSH 主机');
  const target = { hostId, loginAs, connectionId, directory };
  verify(ssh, target);
  const canonical = await ssh.withSftpSession(hostId, (sftp, current) => canonicalDirectory(sftp, directory, () => { current(); verify(ssh, target); }));
  return { ...target, directory: canonical };
}

async function openLocal(source: string): Promise<{ file: FileHandle; size: number; mtime: number; ctime: number }> {
  const prior = await lstat(source);
  if (!prior.isFile() || prior.size > MAX_FILE_BYTES) throw new Error('Unsupported local file');
  const file = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = await file.stat();
    if (!current.isFile() || current.dev !== prior.dev || current.ino !== prior.ino || current.size > MAX_FILE_BYTES) throw new Error('Local file changed');
    return { file, size: current.size, mtime: current.mtimeMs, ctime: current.ctimeMs };
  } catch (error) { await file.close().catch(() => undefined); throw error; }
}

async function stage(sftp: SFTPWrapper, handle: Buffer, source: Awaited<ReturnType<typeof openLocal>>, check: () => void): Promise<void> {
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (let offset = 0; offset < source.size;) {
    check();
    const { bytesRead } = await source.file.read(buffer, 0, Math.min(buffer.length, source.size - offset), offset);
    if (bytesRead <= 0) throw new Error('Local file changed');
    check();
    await done((cb) => sftp.write(handle, buffer, 0, bytesRead, offset, cb));
    offset += bytesRead;
  }
  const current = await source.file.stat();
  if (current.size !== source.size || current.mtimeMs !== source.mtime || current.ctimeMs !== source.ctime) throw new Error('Local file changed');
}

async function uploadFile(sftp: SFTPWrapper, directory: string, sourcePath: string, name: string, check: () => void): Promise<ManualSftpUploadFile['status']> {
  if (await canonicalDirectory(sftp, directory, check) !== directory) throw new Error('上传目标目录已变化');
  const destination = path.posix.join(directory, name);
  if (await lstatRemote(sftp, destination)) return 'exists';
  const source = await openLocal(sourcePath).catch(() => undefined);
  if (!source) return 'local-file-error';
  const temporary = path.posix.join(directory, `.cloudhelm-upload-${randomUUID()}`);
  let owned = false;
  let handle: Buffer | undefined;
  try {
    check();
    handle = await call<Buffer>((cb) => sftp.open(temporary, 'wx', { mode: 0o600 }, cb));
    owned = true;
    await stage(sftp, handle, source, check);
    check();
    await done((cb) => sftp.close(handle!, cb));
    handle = undefined;
    if (await canonicalDirectory(sftp, directory, check) !== directory) throw new Error('上传目标目录已变化');
    if (await lstatRemote(sftp, destination)) return 'exists';
    // SFTP v3 rename is create-only. Never fall back to the overwrite extension.
    check();
    await done((cb) => sftp.rename(temporary, destination, cb));
    owned = false;
    return 'uploaded';
  } catch (error) { return hasCode(error, 3) ? 'permission-denied' : 'unconfirmed'; }
  finally {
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

export async function uploadManualSftp(ssh: TransferTransport, target: ManualSftpTarget, paths: string[]): Promise<ManualSftpUploadResult> {
  const names = paths.map((source) => path.basename(source));
  if (!paths.length || paths.length > 16 || paths.some((source) => !path.isAbsolute(source)) || names.some((name) => !name || name === '.' || name === '..'
    || /[\\/]/u.test(name) || CONTROLS.test(name)) || new Set(names).size !== names.length) throw new Error('无效的本地文件选择');
  verify(ssh, target);
  const files: ManualSftpUploadFile[] = [];
  const signal = AbortSignal.timeout(TRANSFER_TIME);
  let current: string | undefined;
  try {
    await ssh.withSftpSession(target.hostId, async (sftp, active) => {
      const check = (): void => { signal.throwIfAborted(); active(); verify(ssh, target); };
      for (const [index, name] of names.entries()) {
        check(); current = name;
        const status = await uploadFile(sftp, target.directory, paths[index]!, name, check);
        check();
        files.push({ name, status }); current = undefined;
        if (status === 'unconfirmed') break;
      }
    }, signal, TRANSFER_TIME + 1000);
  } catch {
    if (current) files.push({ name: current, status: 'unconfirmed' });
    else if (!files.length) throw new Error('无法打开 SFTP 通道，未开始上传');
  }
  return { status: 'finished', directory: target.directory, files, stopped: files.length < names.length };
}
