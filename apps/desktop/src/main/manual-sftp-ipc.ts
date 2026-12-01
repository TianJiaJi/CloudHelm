import { basename, isAbsolute } from 'node:path';
import { dialog, ipcMain, type BrowserWindow } from 'electron';
import type { HostView, ManualSftpUploadRequest, ManualSftpUploadResult } from '@cloudhelm/contracts';
import type { ManualSftpTarget } from '@cloudhelm/contracts/runtime';
import type { RuntimeBridge } from './runtime-bridge.js';

const singleLine = (value: string): string => value.replace(/[\u0000-\u001f\u007f]/gu, ' ');

/** Local files always come from a native picker; the renderer never supplies a local path or a transfer grant. */
export function registerManualSftpIpc(window: () => BrowserWindow | null, source: { getHost(id: string): HostView }, runtime: Pick<RuntimeBridge, 'call'>): void {
  let busy = false;
  ipcMain.handle('cloudhelm:upload-remote', async (event, request: ManualSftpUploadRequest): Promise<ManualSftpUploadResult> => {
    const owner = window();
    const frame = event.senderFrame;
    function verifyWindow(): void {
      if (!owner || owner.isDestroyed() || owner !== window() || event.sender !== owner.webContents || !frame || frame !== owner.webContents.mainFrame)
        throw new Error('文件传输入口已失效');
    }
    verifyWindow();
    if (busy) throw new Error('请先完成当前文件上传');
    if (!request || typeof request.hostId !== 'string' || typeof request.directory !== 'string' || request.directory.length > 4096
      || !request.directory || /[\u0000-\u001f\u007f]/u.test(request.directory)) throw new Error('无效的远程目录');
    const { hostId, directory } = request;
    const connected = (): HostView => {
      const host = source.getHost(hostId);
      if (host.archived || host.status !== 'connected') throw new Error('请先正式连接此 SSH 主机');
      return host;
    };
    const host = connected();
    busy = true;
    try {
      const target = await runtime.call<ManualSftpTarget>({ method: 'prepare-manual-sftp', hostId, directory });
      verifyWindow();
      const picker = await dialog.showOpenDialog(owner!, { title: `选择要上传到 ${singleLine(host.label)} 的本地文件`, buttonLabel: '继续',
        properties: ['openFile', 'multiSelections', 'dontAddToRecent'] });
      if (picker.canceled || !picker.filePaths.length) return { status: 'canceled' };
      const paths = [...new Set(picker.filePaths)];
      const names = paths.map((path) => basename(path));
      if (paths.length > 16 || paths.some((path) => !isAbsolute(path)) || names.some((name) => !name || name === '.' || name === '..'
        || /[\\/\u0000-\u001f\u007f]/u.test(name)) || new Set(names).size !== names.length) throw new Error('每次可上传最多 16 个文件，文件名必须有效且不能重复');
      verifyWindow();
      const confirmation = await dialog.showMessageBox(owner!, {
        title: '确认 SFTP 上传', type: 'question', message: `向 ${singleLine(host.label)} 上传 ${paths.length} 个文件？`,
        detail: `${singleLine(host.username)}@${singleLine(host.address)}:${host.port}\n目标目录：${target.directory}\n\n${names.join('\n')}\n\n已有文件不会覆盖。`,
        buttons: ['取消', '上传'], defaultId: 0, cancelId: 0, noLink: true
      });
      if (confirmation.response !== 1) return { status: 'canceled' };
      verifyWindow(); connected();
      return await runtime.call<ManualSftpUploadResult>({ method: 'manual-sftp-upload', target, paths });
    } finally { busy = false; }
  });
}
