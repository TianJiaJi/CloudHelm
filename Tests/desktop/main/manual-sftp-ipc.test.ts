import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { HostView } from '@cloudhelm/contracts';
import type { RuntimeCall } from '@cloudhelm/contracts/runtime';
import { registerManualSftpIpc } from '../../../apps/desktop/src/main/manual-sftp-ipc.js';

type Handler = (event: { sender: object; senderFrame: object }, input: unknown) => Promise<unknown>;
const native = vi.hoisted(() => ({ handle: vi.fn<(channel: string, handler: Handler) => void>(), open: vi.fn(), confirm: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle: native.handle }, dialog: { showOpenDialog: native.open, showMessageBox: native.confirm } }));

function setup() {
  const contents = { mainFrame: {} };
  const owner = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow;
  const from = { sender: contents, senderFrame: contents.mainFrame };
  const host: HostView = { id: 'fixture', label: 'Fixture', username: 'tester', address: 'local.test', port: 22, auth: 'password',
    defaultMode: 'ask', status: 'connected', policyRevision: 1, protectedPaths: [] };
  const binding = { hostId: host.id, loginAs: host.username, connectionId: 'trusted-generation', directory: '/resolved/uploads' };
  const call = vi.fn(async (request: RuntimeCall): Promise<unknown> => request.method === 'prepare-manual-sftp' ? binding : { status: 'finished' });
  registerManualSftpIpc(() => owner, { getHost: () => host }, { call: call as <T>(request: RuntimeCall) => Promise<T> });
  return { invoke: native.handle.mock.calls[0]![1], call, from, binding, host };
}

beforeEach(() => { vi.clearAllMocks(); });

describe('native manual upload consent', () => {
  it('confirms the exact canonical directory and ignores any renderer-supplied local paths', async () => {
    const { invoke, call, from, binding } = setup();
    const chosen = path.resolve('chosen.txt');
    native.open.mockResolvedValueOnce({ canceled: false, filePaths: [chosen] });
    native.confirm.mockResolvedValueOnce({ response: 1 });
    await invoke(from, { hostId: 'fixture', directory: './uploads', paths: [path.resolve('unselected.txt')] });
    expect(native.confirm).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ detail: expect.stringContaining(binding.directory), cancelId: 0, defaultId: 0 }));
    expect(call.mock.calls.map(([request]) => request)).toEqual([
      { method: 'prepare-manual-sftp', hostId: 'fixture', directory: './uploads' },
      { method: 'manual-sftp-upload', target: binding, paths: [chosen] }
    ]);
  });

  it('cancellation and foreign frames cannot dispatch a write', async () => {
    const { invoke, call, from } = setup();
    const input = { hostId: 'fixture', directory: './uploads' };
    await expect(invoke({ ...from, senderFrame: {} }, input)).rejects.toThrow('入口已失效');
    expect(call).not.toHaveBeenCalled();
    native.open.mockResolvedValueOnce({ canceled: false, filePaths: [path.resolve('chosen.txt')] });
    native.confirm.mockResolvedValueOnce({ response: 0 });
    await expect(invoke(from, input)).resolves.toEqual({ status: 'canceled' });
    expect(call).toHaveBeenCalledOnce();
  });
});
