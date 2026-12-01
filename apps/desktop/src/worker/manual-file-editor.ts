import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { SFTPWrapper, Stats } from 'ssh2';
import type { SshTransport } from '@cloudhelm/adapters';
import type { ManualFileInspectResult, ManualSftpTarget } from '@cloudhelm/contracts/runtime';

const limit = 1024 * 1024;
const bad = /[\u0000-\u001f\u007f]/u;
export type ExplorerTransport = Pick<SshTransport, 'matchesConnection' | 'withSftpSession'>;
export interface EditorRevision { sha256: string; mode: number; uid: number; gid: number; mtime: number }
const call = <T>(run: (done: (error: Error | null | undefined, result: T) => void) => void): Promise<T> =>
  new Promise((resolve, reject) => run((error, result) => error ? reject(error) : resolve(result)));
const done = (run: (cb: (error?: Error | null) => void) => void): Promise<void> =>
  new Promise((resolve, reject) => run((error) => error ? reject(error) : resolve()));
export const hasSftpCode = (error: unknown, code: number): boolean => !!error && typeof error === 'object' && 'code' in error && error.code === code;
export function validRemoteName(name: string): boolean { return !!name && name !== '.' && name !== '..' && Buffer.byteLength(name) <= 255 && !bad.test(name) && !/[\\/]/u.test(name); }

export async function explorerSession<T>(ssh: ExplorerTransport, target: ManualSftpTarget,
  work: (sftp: SFTPWrapper, active: () => void) => Promise<T>, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  return ssh.withSftpSession(target.hostId, async (sftp, current) => {
    const active = () => {
      signal?.throwIfAborted(); current();
      if (!ssh.matchesConnection(target.hostId, target.loginAs, target.connectionId)) throw new Error('SSH 登录已变化，请重新打开');
    };
    await checkExplorerDirectory(sftp, target.directory, active);
    const value = await work(sftp, active);
    active();
    return value;
  }, signal, timeoutMs);
}

export async function checkExplorerDirectory(sftp: SFTPWrapper, directory: string, active: () => void): Promise<void> {
  active();
  if (!posix.isAbsolute(directory) || posix.normalize(directory) !== directory || bad.test(directory)) throw new Error('目录绑定无效');
  const current = await call<string>((cb) => sftp.realpath(directory, cb));
  if (current !== directory || !(await entry(sftp, directory))?.isDirectory()) throw new Error('目标目录已变化');
  active();
}

async function entry(sftp: SFTPWrapper, path: string): Promise<Stats | undefined> {
  try { return await call<Stats>((cb) => sftp.lstat(path, cb)); }
  catch (error) { if (hasSftpCode(error, 2)) return undefined; throw error; }
}

function sameStat(a: Stats, b: Stats): boolean {
  return [a.mode, a.uid, a.gid, a.size, a.mtime].every((field, index) => field === [b.mode, b.uid, b.gid, b.size, b.mtime][index]);
}

async function readHandle(sftp: SFTPWrapper, handle: Buffer, active: () => void): Promise<{ data: Buffer; stat: Stats }> {
  const stat = await call<Stats>((cb) => sftp.fstat(handle, cb));
  if (!stat.isFile() || stat.size > limit) throw new Error('只能编辑不超过 1 MiB 的普通 UTF-8 文件');
  const data = Buffer.alloc(stat.size);
  for (let offset = 0; offset < data.length;) {
    active();
    const count = await call<number>((cb) => sftp.read(handle, data, offset, Math.min(32 * 1024, data.length - offset), offset, cb));
    if (!count) throw new Error('文件在读取时发生变化');
    offset += count;
  }
  if (!sameStat(stat, await call<Stats>((cb) => sftp.fstat(handle, cb)))) throw new Error('文件在读取时发生变化');
  return { data, stat };
}

function revision(data: Buffer, stat: Stats): EditorRevision {
  return { sha256: createHash('sha256').update(data).digest('hex'), mode: stat.mode, uid: stat.uid, gid: stat.gid, mtime: stat.mtime };
}

function regular(stat: Stats | undefined): Stats {
  if (!stat?.isFile() || stat.isSymbolicLink()) throw new Error('只能打开普通文件，不跟随符号链接');
  return stat;
}

export function inspectManualFile(ssh: ExplorerTransport, target: ManualSftpTarget, name: string): Promise<ManualFileInspectResult> {
  if (!validRemoteName(name)) throw new Error('远程文件名无效');
  return explorerSession(ssh, target, async (sftp, active) => {
    const path = posix.join(target.directory, name);
    const expected = await entry(sftp, path);
    if (!expected?.isFile() || expected.isSymbolicLink()) return { status: 'unavailable', reason: 'not-regular' };
    if (expected.size > limit) return { status: 'unavailable', reason: 'too-large' };
    let handle: Buffer, writable = true;
    active();
    try { handle = await call<Buffer>((cb) => sftp.open(path, 'r+', cb)); }
    catch (error) {
      // SFTP v3 servers may return generic failure for a read-only mount.
      if (!hasSftpCode(error, 3) && !hasSftpCode(error, 4)) throw error;
      writable = false; active();
      try { handle = await call<Buffer>((cb) => sftp.open(path, 'r', cb)); }
      catch (readError) { if (hasSftpCode(readError, 3)) return { status: 'unavailable', reason: 'permission-denied' }; throw readError; }
    }
    try {
      const { data, stat } = await readHandle(sftp, handle, active);
      if (!sameStat(expected, stat) || !sameStat(stat, regular(await entry(sftp, path)))) throw new Error('文件已变化，请重新打开');
      if (data.includes(0)) return { status: 'unavailable', reason: 'binary' };
      let text: string;
      try { text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(data); }
      catch { return { status: 'unavailable', reason: 'non-utf8' }; }
      return { status: 'opened', text, writable, revision: revision(data, stat) };
    } finally { await done((cb) => sftp.close(handle, cb)); }
  });
}

export async function saveManualFile(ssh: ExplorerTransport, target: ManualSftpTarget, name: string, expected: EditorRevision, text: string): Promise<EditorRevision> {
  if (!validRemoteName(name) || typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > limit) throw new Error('仅支持不超过 1 MiB 的 UTF-8 文本');
  const bytes = Buffer.from(text, 'utf8');
  let writing = false;
  try { return await explorerSession(ssh, target, async (sftp, active) => {
    const path = posix.join(target.directory, name);
    const initial = regular(await entry(sftp, path));
    active();
    const handle = await call<Buffer>((cb) => sftp.open(path, 'r+', cb));
    try {
      const prior = await readHandle(sftp, handle, active);
      if (!sameStat(initial, prior.stat) || JSON.stringify(revision(prior.data, prior.stat)) !== JSON.stringify(expected)) throw new Error('源文件已更新，未覆盖；请重新打开');
      await checkExplorerDirectory(sftp, target.directory, active);
      if (!sameStat(prior.stat, regular(await entry(sftp, path)))) throw new Error('目标文件已变化');
      for (let offset = 0; offset < bytes.length; offset += 32 * 1024) {
        active(); writing = true;
        await done((cb) => sftp.write(handle, bytes, offset, Math.min(bytes.length - offset, 32 * 1024), offset, cb));
      }
      if (bytes.length !== prior.data.length) {
        active(); writing = true; await done((cb) => sftp.fsetstat(handle, { size: bytes.length }, cb));
      }
      const result = await readHandle(sftp, handle, active);
      if (!result.data.equals(bytes) || !sameStat(result.stat, regular(await entry(sftp, path)))) throw new Error('未能确认文件完整保存');
      return revision(result.data, result.stat);
    } finally { await done((cb) => sftp.close(handle, cb)); }
  }); } catch (error) {
    if (writing) throw new Error('保存结果不明，文件可能部分更新；请重新打开核对，不会自动重试');
    if (hasSftpCode(error, 3)) throw new Error('当前登录身份无写入权限，未保存');
    throw error;
  }
}
