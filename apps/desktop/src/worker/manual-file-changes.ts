import { posix } from 'node:path';
import type { SFTPWrapper, Stats } from 'ssh2';
import type { ManualSftpTarget } from '@cloudhelm/contracts/runtime';
import { checkExplorerDirectory, explorerSession, hasSftpCode, validRemoteName, type ExplorerTransport } from './manual-file-editor.js';

export type ExplorerChange = { kind: 'mkdir' | 'create' | 'delete'; name: string }
  | { kind: 'move'; name: string; destination: ManualSftpTarget; destinationName: string };
const done = (run: (cb: (error?: Error | null) => void) => void): Promise<void> =>
  new Promise((resolve, reject) => run((error) => error ? reject(error) : resolve()));
async function stat(sftp: SFTPWrapper, path: string): Promise<Stats | undefined> {
  try { return await new Promise<Stats>((resolve, reject) => sftp.lstat(path, (error, value) => error ? reject(error) : resolve(value))); }
  catch (error) { if (hasSftpCode(error, 2)) return undefined; throw error; }
}

export async function changeManualFile(ssh: ExplorerTransport, target: ManualSftpTarget, change: ExplorerChange): Promise<void> {
  if (!validRemoteName(change.name) || (change.kind === 'move' && (!validRemoteName(change.destinationName)
    || change.destination.hostId !== target.hostId || change.destination.loginAs !== target.loginAs
    || change.destination.connectionId !== target.connectionId))) throw new Error('远程文件操作绑定无效');
  let dispatched = false;
  try { await explorerSession(ssh, target, async (sftp, active) => {
    const source = posix.join(target.directory, change.name);
    const existing = await stat(sftp, source);
    if (change.kind === 'mkdir' || change.kind === 'create') {
      if (existing) throw new Error('同名条目已存在，不覆盖');
      active(); dispatched = true;
      if (change.kind === 'mkdir') await done((cb) => sftp.mkdir(source, { mode: 0o755 }, cb));
      else {
        const handle = await new Promise<Buffer>((resolve, reject) => sftp.open(source, 'wx', { mode: 0o600 }, (error, value) => error ? reject(error) : resolve(value)));
        await done((cb) => sftp.close(handle, cb));
      }
      return;
    }
    if (!existing || existing.isSymbolicLink() || !(existing.isFile() || existing.isDirectory())) throw new Error('仅支持操作普通文件或目录，不跟随符号链接');
    if (change.kind === 'delete') {
      active(); dispatched = true;
      if (existing.isDirectory()) await done((cb) => sftp.rmdir(source, cb));
      else await done((cb) => sftp.unlink(source, cb));
      return;
    }
    if (change.kind !== 'move') throw new Error('无效的文件操作');
    await checkExplorerDirectory(sftp, change.destination.directory, active);
    const destination = posix.join(change.destination.directory, change.destinationName);
    if (await stat(sftp, destination)) throw new Error('目标已存在，不覆盖');
    await checkExplorerDirectory(sftp, target.directory, active);
    active(); dispatched = true;
    await done((cb) => sftp.rename(source, destination, cb));
  }); } catch (error) {
    if (hasSftpCode(error, 3)) throw new Error('当前登录身份权限不足');
    if (dispatched) throw new Error('未确认操作完成。目录删除仅支持空目录；请刷新核对，不会自动重试');
    throw error;
  }
}
