import { randomUUID } from 'node:crypto';
import { isAbsolute, posix } from 'node:path';
import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { HostView, ManualFileOpenResult } from '@cloudhelm/contracts';
import type { ManualFileInspectResult, ManualFileRevision, ManualSftpTarget, RuntimeCall } from '@cloudhelm/contracts/runtime';
import type { RuntimeBridge } from './runtime-bridge.js';

interface Session { owner: BrowserWindow; target: ManualSftpTarget; name: string; revision: ManualFileRevision; expiresAt: number; busy: boolean }
const safeLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f]/gu, ' ');
function split(value: unknown): { directory: string; name: string } {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\\\u0000-\u001f\u007f]/u.test(value) || value.endsWith('/')) throw new Error('远程路径无效');
  const name = posix.basename(value);
  if (!name || name === '.' || name === '..' || Buffer.byteLength(name) > 255) throw new Error('远程文件名无效');
  return { directory: posix.dirname(value), name };
}

export function registerManualFileIpc(window: () => BrowserWindow | null, source: { getHost(id: string): HostView }, runtime: Pick<RuntimeBridge, 'call'>): void {
  const sessions = new Map<string, Session>();
  const activeDialogs = new Set<BrowserWindow>();
  function ownerFor(event: IpcMainInvokeEvent): BrowserWindow {
    const owner = window();
    if (!owner || owner.isDestroyed() || owner.webContents !== event.sender || owner.webContents.mainFrame !== event.senderFrame) throw new Error('文件入口已失效');
    return owner;
  }
  function hostFor(id: unknown): HostView {
    if (typeof id !== 'string') throw new Error('主机无效');
    const host = source.getHost(id);
    if (host.status !== 'connected' || host.archived) throw new Error('请先正式连接此 SSH 主机');
    return host;
  }
  async function prepare(host: HostView, directory: string): Promise<ManualSftpTarget> {
    return runtime.call({ method: 'prepare-manual-sftp', hostId: host.id, directory });
  }
  async function confirm(owner: BrowserWindow, title: string, message: string, detail: string, button: string): Promise<boolean> {
    if (activeDialogs.has(owner)) throw new Error('请先处理当前文件确认');
    activeDialogs.add(owner);
    try {
      const result = await dialog.showMessageBox(owner, { type: 'warning', title, message, detail, buttons: ['取消', button], defaultId: 0, cancelId: 0, noLink: true });
      return result.response === 1;
    } finally { activeDialogs.delete(owner); }
  }
  ipcMain.handle('cloudhelm:download-manual-file', async (event, input: { hostId?: unknown; path?: unknown }): Promise<boolean> => {
    const owner = ownerFor(event), host = hostFor(input?.hostId);
    const { directory, name } = split(input?.path);
    const target = await prepare(host, directory);
    if (activeDialogs.has(owner)) throw new Error('请先处理当前文件确认');
    activeDialogs.add(owner);
    try {
      ownerFor(event);
      const result = await dialog.showSaveDialog(owner, { title: `从 ${safeLine(host.label)} 下载文件`, defaultPath: safeLine(name),
        buttonLabel: '下载', properties: ['dontAddToRecent'] });
      if (result.canceled || !result.filePath) return false;
      if (!isAbsolute(result.filePath)) throw new Error('下载位置无效');
      ownerFor(event); hostFor(host.id);
      await runtime.call({ method: 'manual-file-download', target, name, local: result.filePath });
      return true;
    } finally { activeDialogs.delete(owner); }
  });
  ipcMain.handle('cloudhelm:open-manual-file', async (event, input: { hostId?: unknown; path?: unknown }): Promise<ManualFileOpenResult> => {
    const owner = ownerFor(event);
    const host = hostFor(input?.hostId);
    const { directory, name } = split(input?.path);
    const target = await prepare(host, directory);
    const result = await runtime.call<ManualFileInspectResult>({ method: 'manual-file-inspect', target, name });
    const path = posix.join(target.directory, name);
    ownerFor(event); hostFor(host.id);
    if (result.status === 'unavailable') return { status: 'unavailable', path, reason: result.reason };
    const reason = !result.writable ? '当前登录账号不能写入此文件。' : undefined;
    if (reason && !await confirm(owner, '只读文件', reason, `${safeLine(host.label)} · ${path}`, '只读打开')) return { status: 'canceled' };
    ownerFor(event); hostFor(host.id);
    const id = randomUUID();
    if (result.writable) {
      for (const [key, value] of sessions) if (!value.busy && (value.expiresAt < Date.now() || value.owner.isDestroyed())) sessions.delete(key);
      if (sessions.size >= 24) throw new Error('已打开的远程文件过多，请先关闭其他编辑器');
      sessions.set(id, { owner, target, name, revision: result.revision, expiresAt: Date.now() + 30 * 60_000, busy: false });
    }
    return { status: 'opened', file: { id, path, text: result.text, writable: result.writable, reason } };
  });
  ipcMain.handle('cloudhelm:close-manual-file', (event, id: unknown) => {
    const owner = ownerFor(event);
    if (typeof id === 'string' && sessions.get(id)?.owner === owner) sessions.delete(id);
  });
  ipcMain.handle('cloudhelm:save-manual-file', async (event, input: { id?: unknown; text?: unknown }): Promise<void> => {
    const owner = ownerFor(event);
    const id = input?.id;
    if (typeof id !== 'string' || typeof input.text !== 'string' || Buffer.byteLength(input.text) > 1024 * 1024) throw new Error('文件内容无效或超出 1 MiB');
    const session = sessions.get(id);
    if (!session || session.owner !== owner || session.expiresAt < Date.now() || session.busy) throw new Error('编辑会话不可用，请重新打开');
    hostFor(session.target.hostId);
    session.busy = true;
    try {
      session.revision = await runtime.call({ method: 'manual-file-save', target: session.target, name: session.name, revision: session.revision, text: input.text });
      session.expiresAt = Date.now() + 30 * 60_000;
    } catch (error) { sessions.delete(id); throw error; }
    finally { session.busy = false; }
  });
  ipcMain.handle('cloudhelm:change-manual-file', async (event, input: { kind?: unknown; hostId?: unknown; path?: unknown; destination?: unknown }): Promise<boolean> => {
    const owner = ownerFor(event), host = hostFor(input?.hostId);
    const { directory, name } = split(input?.path);
    const kind = input?.kind;
    if (kind !== 'mkdir' && kind !== 'create' && kind !== 'delete' && kind !== 'move') throw new Error('未知文件操作');
    const target = await prepare(host, directory);
    let change: Extract<RuntimeCall, { method: 'manual-file-change' }>['change'];
    if (kind === 'move') {
      const next = split(input.destination), destination = await prepare(host, next.directory);
      change = { kind, name, destination, destinationName: next.name };
    } else change = { kind, name };
    if (kind === 'delete') {
      ownerFor(event);
      if (!await confirm(owner, '删除远程条目', '确定永久删除？目录必须为空。', `${safeLine(host.label)} · ${posix.join(target.directory, name)}`, '删除')) return false;
    }
    ownerFor(event); hostFor(host.id);
    await runtime.call({ method: 'manual-file-change', target, change });
    return true;
  });
}
