import type { SkillDraftView } from '@cloudhelm/contracts';
import { Button } from './ui/index.js';
import styles from './model-settings.module.css';

export function SkillDraftReview({ drafts, busy, decide }: {
  drafts: SkillDraftView[]; busy: boolean; decide(draft: SkillDraftView, approve: boolean): Promise<void>;
}): React.JSX.Element | null {
  if (!drafts.length) return null;
  return <section aria-label="待审核技能草案" className={styles.fields}>
    <h3>待审核草案</h3>
    <p>先阅读描述与全部正文。发布后，技能才会出现在聊天框的技能菜单中，不会自动添加到对话。</p>
    {drafts.map((draft) => <details key={`${draft.id}:${draft.digest}`}>
      <summary>{draft.id} · AI 草案</summary>
      <p>{draft.description}</p>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '22rem', overflow: 'auto' }}>{draft.body}</pre>
      <p className={styles.hint}>来源对话：{draft.taskId} · 截止：{new Date(draft.expiresAt).toLocaleString()}</p>
      <div className={styles.urlRow}>
        <Button variant="primary" disabled={busy} onClick={() => void decide(draft, true)}>批准并发布</Button>
        <Button disabled={busy} onClick={() => void decide(draft, false)}>拒绝草案</Button>
      </div>
    </details>)}
  </section>;
}
