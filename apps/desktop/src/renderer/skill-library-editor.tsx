import { useState } from 'react';
import type { SkillDraftInput, SkillView } from '@cloudhelm/contracts';
import { Button } from './ui/index.js';
import { SkillFilesEditor } from './skill-files-editor.js';
import styles from './model-settings.module.css';

export type SkillEditState = { initial: SkillDraftInput; ref?: SkillView };
const empty: SkillDraftInput = { id: '', description: '', body: '' };
export const newSkill = (): SkillEditState => ({ initial: empty });

export function SkillLibraryEditor({ entry, close, changed }: { entry: SkillEditState; close(): void; changed(): void }): React.JSX.Element {
  const [draft, setDraft] = useState(entry.initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const readOnly = !!entry.ref && !entry.ref.source;
  async function save(remove: boolean): Promise<void> {
    if (busy || readOnly) return;
    setBusy(true); setError('');
    try {
      if (remove && entry.ref) await window.cloudhelm.writeSkill({ kind: 'delete', expected: entry.ref });
      else if (!remove) await window.cloudhelm.writeSkill({ kind: 'save', draft, expected: entry.ref });
      changed(); close();
    } catch (issue) { setError(issue instanceof Error ? issue.message : '技能操作未完成'); }
    finally { setBusy(false); }
  }
  return <form className={styles.fields} aria-label="技能编辑器" onSubmit={(event) => { event.preventDefault(); void save(false); }}>
    <h3>{readOnly ? '内置技能 · 只读' : entry.ref ? '编辑技能' : '新建或导入技能'}</h3>
    <label>技能名称<input value={draft.id} readOnly={!!entry.ref} required maxLength={48} onChange={(event) => setDraft({ ...draft, id: event.target.value })} /></label>
    <label>描述<input value={draft.description} readOnly={readOnly} required maxLength={500} onChange={(event) => setDraft({ ...draft, description: event.target.value })} /></label>
    <label>Markdown 正文<textarea value={draft.body} readOnly={readOnly} required rows={10} maxLength={32768}
      spellCheck={false} style={{ display: 'block', width: '100%', fontFamily: 'monospace' }} onChange={(event) => setDraft({ ...draft, body: event.target.value })} /></label>
    <SkillFilesEditor files={draft.files ?? []} readOnly={readOnly} onChange={(files) => {
      const { id, description, body } = draft;
      setDraft(files.length ? { id, description, body, files } : { id, description, body });
    }} />
    {error && <p role="alert">{error}</p>}
    <div className={styles.urlRow}>
      {!readOnly && <Button type="submit" variant="primary" disabled={busy}>保存技能</Button>}
      {!!entry.ref?.source && (deleting ? <><Button disabled={busy} onClick={() => void save(true)}>确认删除技能</Button>
        <Button disabled={busy} onClick={() => setDeleting(false)}>取消删除</Button></>
        : <Button disabled={busy} onClick={() => setDeleting(true)}>删除技能</Button>)}
      <Button disabled={busy} onClick={close}>关闭</Button>
    </div>
  </form>;
}
