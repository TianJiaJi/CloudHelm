import { useState } from 'react';
import type { SkillDraftView } from '@cloudhelm/contracts';
import { Button } from './ui/index.js';
import { SettingsModal } from './settings-modal.js';
import { SkillDocumentPreview } from './skill-document-preview.js';
import styles from './extension-settings.module.css';

export function skillOriginLabel(origin?: string): string {
  return origin === 'main' ? '主代理草案' : origin?.startsWith('subagent:') ? '子代理草案' : 'AI 草案';
}

export function SkillDraftReview({ draft, busy, decide, close, error }: {
  draft: SkillDraftView; busy: boolean; decide(approve: boolean): Promise<void>; close(): void; error?: string;
}): React.JSX.Element {
  const [confirmed, confirm] = useState(false);
  return <SettingsModal title={`审核技能 · ${draft.id}`} subtitle={`${skillOriginLabel(draft.origin)} · 截止 ${new Date(draft.expiresAt).toLocaleString()}`}
    close={close} busy={busy} footer={<>
      <Button disabled={busy} onClick={close}>稍后处理</Button>
      <Button disabled={busy} onClick={() => void decide(false)}>拒绝草案</Button>
      <Button variant="primary" disabled={busy || !confirmed} onClick={() => void decide(true)}>批准并发布</Button>
    </>}>
    <SkillDocumentPreview draft={draft} />
    <p className={styles.hint}>请核对脚本与指令的用途。发布不会运行文件，也不授予 SSH 或操作批准权限。来源对话：{draft.taskId}</p>
    <label className={styles.inlineCheck}><input type="checkbox" checked={confirmed} disabled={busy}
      onChange={(event) => confirm(event.target.checked)} />我已检查正文及全部附属文件</label>
    {error && <p role="alert" className={styles.error}>{error}</p>}
  </SettingsModal>;
}
