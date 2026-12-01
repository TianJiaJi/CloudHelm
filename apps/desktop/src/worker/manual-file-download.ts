import { randomUUID } from 'node:crypto';
import { link, lstat, open, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix } from 'node:path';
import type { Stats } from 'ssh2';
import type { ManualSftpTarget } from '@cloudhelm/contracts/runtime';
import { explorerSession, validRemoteName, type ExplorerTransport } from './manual-file-editor.js';

const MAX = 1024 ** 3;
const call = <T>(run: (cb: (error: Error | null | undefined, value: T) => void) => void): Promise<T> =>
  new Promise((resolve, reject) => run((error, value) => error ? reject(error) : resolve(value)));
const done = (run: (cb: (error?: Error | null) => void) => void): Promise<void> =>
  new Promise((resolve, reject) => run((error) => error ? reject(error) : resolve()));
const same = (first: Stats, next: Stats): boolean => first.size === next.size && first.mode === next.mode
  && first.mtime === next.mtime && first.uid === next.uid && first.gid === next.gid;

export async function downloadManualFile(ssh: ExplorerTransport, target: ManualSftpTarget, name: string, local: string): Promise<void> {
  if (!validRemoteName(name) || !isAbsolute(local)) throw new Error('无效的下载目标');
  const destinationExists = await lstat(local).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw new Error('无法访问本地下载目录');
    return false;
  });
  if (destinationExists) throw new Error('本地已有同名条目，未覆盖');
  const staging = join(dirname(local), `.cloudhelm-download-${randomUUID()}`);
  let owned = false;
  const timeout = AbortSignal.timeout(9 * 60_000);
  try {
    const file = await open(staging, 'wx', 0o600);
    owned = true;
    try {
      await explorerSession(ssh, target, async (sftp, current) => {
        const check = () => { timeout.throwIfAborted(); current(); };
        const remote = posix.join(target.directory, name);
        check();
        const expected = await call<Stats>((cb) => sftp.lstat(remote, cb));
        if (!expected.isFile() || expected.isSymbolicLink() || !Number.isSafeInteger(expected.size) || expected.size < 0 || expected.size > MAX)
          throw new Error('仅支持下载不超过 1 GiB 的普通文件');
        check();
        const handle = await call<Buffer>((cb) => sftp.open(remote, 'r', cb));
        try {
          if (!same(expected, await call<Stats>((cb) => sftp.fstat(handle, cb)))) throw new Error('远程文件已变化，未下载');
          const chunk = Buffer.alloc(32 * 1024);
          for (let offset = 0; offset < expected.size;) {
            check();
            const read = await call<number>((cb) => sftp.read(handle, chunk, 0, Math.min(chunk.length, expected.size - offset), offset, cb));
            if (!read) throw new Error('远程文件已变化，未下载');
            for (let written = 0; written < read;) {
              check();
              const { bytesWritten } = await file.write(chunk, written, read - written, offset + written);
              if (!bytesWritten) throw new Error('无法完整写入本地文件');
              written += bytesWritten;
            }
            offset += read;
          }
          const currentStat = await call<Stats>((cb) => sftp.lstat(remote, cb));
          if (currentStat.isSymbolicLink() || !same(expected, currentStat) || !same(expected, await call<Stats>((cb) => sftp.fstat(handle, cb))))
            throw new Error('远程文件已变化，未下载');
        } finally { await done((cb) => sftp.close(handle, cb)); }
      }, timeout, 9 * 60_000);
      await file.sync();
    } finally { await file.close(); }
    timeout.throwIfAborted();
    // Atomically publish without overwriting; never fall back to rename on unsupported filesystems.
    await link(staging, local).catch(() => { throw new Error('无法发布下载：本地同名文件或文件系统不支持安全创建'); });
  } finally { if (owned) await unlink(staging).catch(() => {}); }
}
