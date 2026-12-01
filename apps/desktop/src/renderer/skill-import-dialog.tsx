import { useRef, useState } from 'react';
import type { SkillDraftInput, SkillImportScanView } from '@cloudhelm/contracts';
import { Button, Icon } from './ui/index.js';
import { errorMessage } from './error-presentation.js';
import { SettingsModal } from './settings-modal.js';
import { SkillDirectoryImport } from './skill-directory-import.js';
import styles from './extension-settings.module.css';

const MAX_FILE = 20 * 1024 * 1024;
export function SkillImportDialog({ close, changed, edit }: { close(): void; changed(): void; edit(draft: SkillDraftInput): void }): React.JSX.Element {
  const [scan, setScan] = useState<SkillImportScanView>();
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  async function read(work: () => Promise<SkillImportScanView | SkillDraftInput | null>): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try {
      const result = await work();
      if (result && 'scanId' in result) setScan(result);
      else if (result) edit(result);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(false); }
  }
  if (scan) return <SkillDirectoryImport scan={scan} close={close} changed={changed} edit={edit} />;
  return <SettingsModal title="添加技能包" subtitle="使用从 GitHub 下载的 ZIP、.skill、单个 SKILL.md，或已解压的技能目录。"
    close={close} busy={busy} footer={<>
      <Button className={styles.footerAside} variant="ghost" disabled={busy}
        onClick={() => void read(() => window.cloudhelm.pickSkillImport('directory'))}><Icon name="folder" size={14} />选择已解压目录</Button>
      {busy && <span role="status" className={styles.hint}>正在读取技能包…</span>}
      <Button disabled={busy} onClick={close}>取消</Button>
    </>}>
    <div className={styles.dropZone} data-dragging={dragging} onDragOver={(event) => {
      event.preventDefault(); event.dataTransfer.dropEffect = busy ? 'none' : 'copy'; if (!busy) setDragging(true);
    }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={(event) => {
      event.preventDefault(); setDragging(false);
      if (busy) return;
      const files = Array.from(event.dataTransfer.files);
      void read(async () => {
        const file = files[0];
        if (files.length !== 1 || !file || file.size > MAX_FILE) throw new Error('请拖入一个不超过 20 MB 的技能文件');
        return window.cloudhelm.previewSkillFile(file.name, new Uint8Array(await file.arrayBuffer()));
      });
    }}>
      <Icon name="attach" size={22} />
      <strong>拖放技能文件到这里</strong>
      <span className={styles.hint}>SKILL.md · ZIP · .skill（ZIP）</span>
      <Button type="button" disabled={busy} onClick={() => void read(() => window.cloudhelm.pickSkillImport('file'))}>选择文件</Button>
    </div>
    <p className={styles.hint}>技能需要 UTF-8 的 SKILL.md，顶部含 name 和 description。脚本、模板和参考文件会按相对路径保存；二进制、链接或超限文件不会装入。</p>
    {error && <p role="alert" className={styles.error}>{error}</p>}
  </SettingsModal>;
}
