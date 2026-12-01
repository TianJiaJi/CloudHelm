import { expect, it, vi } from 'vitest';
import type { Stats, SFTPWrapper } from 'ssh2';
import { createRemoteFileIo } from '../../../apps/desktop/src/worker/remote-file-io.js';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';

interface FakeSsh {
  withSftpSession: (hostId: string, action: (sftp: SFTPWrapper, assertActive: () => void, touch: () => void) => Promise<unknown>,
    signal?: AbortSignal, timeoutMs?: number, activityTimeoutMs?: number) => Promise<unknown>;
}

function fakeStat(kind: 'file' | 'directory', size = 0): Stats {
  return { isDirectory: () => kind === 'directory', isSymbolicLink: () => false, isFile: () => kind === 'file',
    size, mode: kind === 'directory' ? 0o40700 : 0o100600, uid: 0, gid: 0, mtime: 0 } as unknown as Stats;
}

function setup(sftp: Partial<Record<'lstat' | 'open' | 'fstat' | 'read' | 'close' | 'readdir', unknown>>) {
  const calls = { activityTimeoutMs: [] as Array<number | undefined>, touches: 0 };
  const ssh: FakeSsh = {
    withSftpSession: async (_hostId, action, _signal, _timeoutMs, activityTimeoutMs) => {
      calls.activityTimeoutMs.push(activityTimeoutMs);
      return action(sftp as unknown as SFTPWrapper, () => undefined, () => { calls.touches++; });
    },
  };
  const hosts: RuntimeHost[] = [{ id: 'host', label: 'fixture', protectedReadPaths: [] } as unknown as RuntimeHost];
  const io = createRemoteFileIo({ taskId: 'task', hosts, ssh: ssh as never });
  return { io, calls };
}

it('downloads past the retired 64MiB ceiling with no maxBytes and wires the activity timeout', async () => {
  const bytes = 64 * 1_048_576 + 1;
  let opened = false;
  const read = vi.fn((_handle: Buffer, buffer: Buffer, _offset: number, length: number, _position: number,
    callback: (error: null, bytesRead: number) => void) => { buffer.fill(7); callback(null, length); });
  const { io, calls } = setup({
    lstat: (path: string, cb: (error: null, stat: Stats) => void) => cb(null, fakeStat('file', bytes)),
    open: (path: string, _mode: string, cb: (error: null, handle: Buffer) => void) => { opened = true; cb(null, Buffer.from(path)); },
    fstat: (_handle: Buffer, cb: (error: null, stat: Stats) => void) => cb(null, fakeStat('file', bytes)),
    read,
    close: (_handle: Buffer, cb: (error: null) => void) => cb(null),
  });
  let sunk = 0;
  const result = await io.download('host', '/tmp/archive.bin', { sink: async (chunk) => { sunk += chunk.length; } });
  expect(result.bytes).toBe(bytes);
  expect(sunk).toBe(bytes);
  expect(result.sha256).toMatch(/^[0-9a-f]{64}$/u);
  expect(opened).toBe(true);
  expect(calls.activityTimeoutMs).toEqual([60_000]);
  expect(calls.touches).toBe(read.mock.calls.length);
  expect(calls.touches).toBeGreaterThan(1024);
});

it('still enforces an explicit maxBytes budget when the caller provides one', async () => {
  const { io } = setup({
    lstat: (path: string, cb: (error: null, stat: Stats) => void) => cb(null, fakeStat('file', 1000)),
  });
  await expect(io.download('host', '/tmp/big.log', { maxBytes: 100, sink: async () => undefined }))
    .rejects.toMatchObject({ code: 'file-too-large' });
});

it('paginates listings through an opaque cursor without losing entries', async () => {
  const entries = Array.from({ length: 1200 }, (_unused, index) => ({ filename: `entry-${index}`, attrs: fakeStat('file', index) }));
  const { io } = setup({
    lstat: (path: string, cb: (error: null, stat: Stats) => void) => cb(null, fakeStat('directory')),
    readdir: (path: string, cb: (error: null, list: typeof entries) => void) => cb(null, entries),
  });
  const first = await io.list('host', '/srv/data');
  expect(first?.entries).toHaveLength(500);
  expect(first?.truncated).toBe(true);
  expect(first?.nextCursor).toBe('500');
  const second = await io.list('host', '/srv/data', undefined, first?.nextCursor);
  expect(second?.entries[0]?.name).toBe('entry-500');
  expect(second?.nextCursor).toBe('1000');
  const third = await io.list('host', '/srv/data', undefined, second?.nextCursor);
  expect(third?.entries).toHaveLength(200);
  expect(third?.truncated).toBe(false);
  expect(third?.nextCursor).toBeUndefined();
  expect(third?.entries[199]?.name).toBe('entry-1199');
  await expect(io.list('host', '/srv/data', undefined, 'not-a-cursor'))
    .rejects.toMatchObject({ code: 'invalid-path' });
});
