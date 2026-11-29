import path from 'node:path';
import type { SshTransport } from '@cloudhelm/adapters';
import type { ManualSftpUploadFile, ManualSftpUploadResult } from '@cloudhelm/contracts';
import type { ManualSftpTarget } from '@cloudhelm/contracts/runtime';
import { canonicalDirectory, streamSftpUpload } from './sftp-streaming-upload.js';

type TransferTransport = Pick<SshTransport, 'connectionId' | 'matchesConnection' | 'withSftpSession'>;
/** No total transfer deadline and no per-batch ceiling: a transfer only fails
 *  when no chunk makes progress for this long, or the user cancels. */
const TRANSFER_ACTIVITY_TIMEOUT_MS = 60_000;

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

export async function uploadManualSftp(ssh: TransferTransport, target: ManualSftpTarget, paths: string[]): Promise<ManualSftpUploadResult> {
  const names = paths.map((source) => path.basename(source));
  if (!paths.length || paths.some((source) => !path.isAbsolute(source)) || names.some((name) => !name || name === '.' || name === '..'
    || /[\\/]/u.test(name) || /[\u0000-\u001f\u007f]/u.test(name)) || new Set(names).size !== names.length) throw new Error('无效的本地文件选择');
  verify(ssh, target);
  const files: ManualSftpUploadFile[] = [];
  let current: string | undefined;
  try {
    await ssh.withSftpSession(target.hostId, async (sftp, active, touch) => {
      const check = (): void => { active(); verify(ssh, target); };
      for (const [index, name] of names.entries()) {
        check(); current = name;
        const uploaded = await streamSftpUpload(sftp, { localPath: paths[index]!, directory: target.directory, name, check, touch: touch ?? (() => undefined) });
        check();
        // Manual uploads never carry a pre-hash or a dispatch claim, so
        // hash-mismatch and claim-rejected cannot occur; the narrowing keeps
        // the IPC contract closed.
        const status = uploaded.status === 'hash-mismatch' || uploaded.status === 'claim-rejected' ? 'unconfirmed' : uploaded.status;
        files.push({ name, status }); current = undefined;
        if (uploaded.status === 'unconfirmed') break;
      }
    }, undefined, undefined, TRANSFER_ACTIVITY_TIMEOUT_MS);
  } catch {
    if (current) files.push({ name: current, status: 'unconfirmed' });
    else if (!files.length) throw new Error('无法打开 SFTP 通道，未开始上传');
  }
  return { status: 'finished', directory: target.directory, files, stopped: files.length < names.length };
}
