import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SFTPWrapper, Stats } from 'ssh2';
import { downloadManualFile } from '../../../apps/desktop/src/worker/manual-file-download.js';
import { inspectManualFile, saveManualFile, type ExplorerTransport } from '../../../apps/desktop/src/worker/manual-file-editor.js';
import { changeManualFile } from '../../../apps/desktop/src/worker/manual-file-changes.js';

const target = { hostId: 'host', loginAs: 'user', connectionId: 'original', directory: '/work' };
const missing = Object.assign(new Error('missing'), { code: 2 });
const denied = Object.assign(new Error('denied'), { code: 3 });
function fixture() {
  let contents = Buffer.from('original\n'), writable = true, active = true;
  const meta = (size: number, directory = false) => ({ size, mode: 0o100644, uid: 1000, gid: 1000, mtime: 1,
    isFile: () => !directory, isDirectory: () => directory, isSymbolicLink: () => false }) as Stats;
  const handle = Buffer.from('handle');
  const sftp = {
    realpath: (path: string, cb: (error: null, value: string) => void) => cb(null, path),
    lstat: (path: string, cb: (error: Error | null, value?: Stats) => void) => {
      if (path === '/work' || path === '/other') cb(null, meta(0, true));
      else if (path === '/work/a.txt') cb(null, meta(contents.length));
      else cb(missing);
    },
    fstat: (_handle: Buffer, cb: (error: null, value: Stats) => void) => cb(null, meta(contents.length)),
    open: vi.fn((_path: string, flags: string, cb: (error: Error | null, value?: Buffer) => void) => {
      if (flags === 'r+' && !writable) cb(denied); else cb(null, handle);
    }),
    close: (_handle: Buffer, cb: () => void) => cb(),
    read: (_handle: Buffer, buffer: Buffer, offset: number, length: number, position: number, cb: (error: null, bytes: number) => void) =>
      cb(null, contents.copy(buffer, offset, position, position + length)),
    write: vi.fn((_handle: Buffer, buffer: Buffer, offset: number, length: number, position: number, cb: () => void) => {
      if (position + length > contents.length) contents = Buffer.concat([contents, Buffer.alloc(position + length - contents.length)]);
      buffer.copy(contents, position, offset, offset + length); cb();
    }),
    fsetstat: (_handle: Buffer, attrs: { size: number }, cb: () => void) => { contents = contents.subarray(0, attrs.size); cb(); },
    mkdir: vi.fn((_path, _attrs, cb) => cb()),
    unlink: vi.fn((_path, cb) => cb()),
    rename: vi.fn((_from, _to, cb) => cb())
  };
  const ssh = { matchesConnection: () => active,
    withSftpSession: (async (_id, execute) => execute(sftp as unknown as SFTPWrapper, () => {})) as ExplorerTransport['withSftpSession'] };
  return { ssh, sftp, change: (text: string | Uint8Array) => { contents = Buffer.from(text); }, connect: (value: boolean) => { active = value; },
    readOnly: () => { writable = false; }, text: () => contents.toString() };
}

describe('manual SFTP file manager', () => {
  it('downloads an exact copy without overwriting an existing local file', async () => {
    const f = fixture();
    const directory = await mkdtemp(join(tmpdir(), 'cloudhelm-sftp-'));
    const output = join(directory, 'copy.txt');
    try {
      await downloadManualFile(f.ssh, target, 'a.txt', output);
      expect(await readFile(output, 'utf8')).toBe('original\n');
      expect(await readdir(directory)).toEqual(['copy.txt']);
      f.change('next');
      await expect(downloadManualFile(f.ssh, target, 'a.txt', output)).rejects.toThrow('未覆盖');
      expect(await readFile(output, 'utf8')).toBe('original\n');
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('probes write access without truncating and opens a read-only file using the same login', async () => {
    const f = fixture(); f.readOnly();
    await expect(inspectManualFile(f.ssh, target, 'a.txt')).resolves.toMatchObject({ writable: false, text: 'original\n' });
    expect(f.sftp.open.mock.calls.map((call) => call[1])).toEqual(['r+', 'r']);
    expect(f.sftp.write).not.toHaveBeenCalled();
  });
  it('reports binary, invalid UTF-8 and oversized files without an editor revision', async () => {
    const f = fixture();
    f.change(Buffer.from([0x48, 0x00, 0x00]));
    await expect(inspectManualFile(f.ssh, target, 'a.txt')).resolves.toEqual({ status: 'unavailable', reason: 'binary' });
    f.change(Buffer.from([0xff, 0xfe]));
    await expect(inspectManualFile(f.ssh, target, 'a.txt')).resolves.toEqual({ status: 'unavailable', reason: 'non-utf8' });
    f.sftp.open.mockClear();
    f.change(Buffer.alloc(1024 * 1024 + 1));
    await expect(inspectManualFile(f.ssh, target, 'a.txt')).resolves.toEqual({ status: 'unavailable', reason: 'too-large' });
    expect(f.sftp.open).not.toHaveBeenCalled();
    expect(f.sftp.write).not.toHaveBeenCalled();
  });
  it('refuses stale content or a replaced connection and verifies an in-place save', async () => {
    const f = fixture();
    const opened = await inspectManualFile(f.ssh, target, 'a.txt');
    if (opened.status !== 'opened') throw new Error('Expected editable file');
    const { revision } = opened;
    f.change('updated\n');
    await expect(saveManualFile(f.ssh, target, 'a.txt', revision, 'short')).rejects.toThrow('源文件已更新');
    expect(f.sftp.write).not.toHaveBeenCalled();
    const fresh = await inspectManualFile(f.ssh, target, 'a.txt');
    if (fresh.status !== 'opened') throw new Error('Expected editable file');
    await saveManualFile(f.ssh, target, 'a.txt', fresh.revision, 'short');
    expect(f.text()).toBe('short');
    f.connect(false);
    await expect(saveManualFile(f.ssh, target, 'a.txt', fresh.revision, 'again')).rejects.toThrow('登录已变化');
    expect(f.sftp.write).toHaveBeenCalledOnce();
  });
  it('creates without overwrite and moves only within the bound SSH connection', async () => {
    const f = fixture();
    await expect(changeManualFile(f.ssh, target, { kind: 'create', name: 'a.txt' })).rejects.toThrow('不覆盖');
    expect(f.sftp.open).not.toHaveBeenCalled();
    await changeManualFile(f.ssh, target, { kind: 'mkdir', name: 'new' });
    expect(f.sftp.mkdir).toHaveBeenCalledWith('/work/new', { mode: 0o755 }, expect.any(Function));
    await changeManualFile(f.ssh, target, { kind: 'move', name: 'a.txt', destination: { ...target, directory: '/other' }, destinationName: 'x.txt' });
    expect(f.sftp.rename).toHaveBeenCalledWith('/work/a.txt', '/other/x.txt', expect.any(Function));
    await expect(changeManualFile(f.ssh, target, { kind: 'move', name: 'a.txt', destination: { ...target, connectionId: 'other' }, destinationName: 'x.txt' })).rejects.toThrow('绑定无效');
    expect(f.sftp.rename).toHaveBeenCalledOnce();
  });
});
