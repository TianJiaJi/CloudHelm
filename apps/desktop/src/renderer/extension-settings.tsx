import { useEffect, useRef, useState } from 'react';
import type { SkillDraftView, SkillImportScanView, SkillView } from '@cloudhelm/contracts';
import { errorMessage } from './error-presentation.js';
import { Button } from './ui/index.js';
import { SkillDraftReview } from './skill-draft-review.js';
import { newSkill, SkillLibraryEditor, type SkillEditState } from './skill-library-editor.js';
import { SkillDirectoryImport } from './skill-directory-import.js';
import styles from './model-settings.module.css';

export function SkillsSettings(): React.JSX.Element {
  const [items, setItems] = useState<SkillView[]>();
  const [drafts, setDrafts] = useState<SkillDraftView[]>([]);
  const lock = useRef(false);
  const [editing, setEditing] = useState<SkillEditState>();
  const [importing, setImporting] = useState<SkillImportScanView>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void Promise.all([window.cloudhelm.listSkills(), window.cloudhelm.listSkillDrafts()]).then(([skills, proposals]) => {
      if (active) { setItems(skills); setDrafts(proposals); }
    })
      .catch((cause: unknown) => { if (active) setError(errorMessage(cause)); });
    return () => { active = false; };
  }, [revision]);
  useEffect(() => window.cloudhelm.onEvent((event) => {
    if (event.type === 'skill-library-changed') setRevision((value) => value + 1);
  }), []);
  async function toggle(skill: SkillView): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy(skill.id); setError('');
    try {
      const { id, version, digest, enabled } = skill;
      await window.cloudhelm.setSkillEnabled({ id, version, digest }, !enabled);
      setItems((list) => list?.map((item) => item.id === id ? { ...item, enabled: !enabled } : item));
    } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(undefined); }
  }
  async function decide(draft: SkillDraftView, approve: boolean): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy(draft.id); setError('');
    try {
      const { id, taskId, digest } = draft;
      await window.cloudhelm.decideSkillDraft({ id, taskId, digest, approve });
      setDrafts((list) => list.filter((entry) => entry.digest !== digest));
    } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(undefined); setRevision((value) => value + 1); }
  }
  async function edit(operation: () => Promise<SkillEditState | null>): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy('editor'); setError('');
    try { const entry = await operation(); if (entry) setEditing(entry); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(undefined); }
  }
  async function scanDirectory(): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy('import'); setError('');
    try {
      const result = await window.cloudhelm.pickSkillImport('directory');
      if (result && 'scanId' in result) setImporting(result);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(undefined); }
  }
  const matched = items?.filter((item) => `${item.id} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <div className={styles.detail} role="tabpanel" id="model-panel-skills" aria-labelledby="model-tab-skills">
    <div className={styles.providerHeading}><div><h2>Skills</h2><p>在聊天框左下角「+」为单条消息选择技能。启用只表示可选，不会自动加载，也不会授予执行权限。</p></div></div>
    <div className={styles.urlRow}>
      <input aria-label="搜索技能库" placeholder="搜索技能" value={query} onChange={(event) => setQuery(event.target.value)} />
      <Button disabled={!!busy || !!editing || !!importing} onClick={() => setEditing(newSkill())}>新建技能</Button>
      <Button disabled={!!busy || !!editing || !!importing} onClick={() => void edit(async () => {
        const initial = await window.cloudhelm.pickSkillImport('file');
        return initial && 'body' in initial ? { initial } : null;
      })}>上传 SKILL.md</Button>
      <Button disabled={!!busy || !!editing || !!importing} onClick={() => void scanDirectory()}>导入技能目录</Button>
    </div>
    <p className={styles.hint}>导入技能目录时会把 SKILL.md 与同目录附属文本文件一并存入技能库；二进制、超大与无效文件自动跳过。附属文件仅在子代理工作区物化，不会自动执行。</p>
    {importing && <SkillDirectoryImport scan={importing} close={() => setImporting(undefined)} changed={() => setRevision((value) => value + 1)} />}
    {editing && <SkillLibraryEditor entry={editing} close={() => setEditing(undefined)} changed={() => setRevision((value) => value + 1)} />}
    {error && <p role="alert" className={styles.loadError}>{error} <Button onClick={() => setRevision((value) => value + 1)}>重新读取</Button></p>}
    {!items && !error && <p role="status">正在读取内置技能…</p>}
    <SkillDraftReview drafts={drafts} busy={!!busy} decide={decide} />
    {matched?.map((skill) => <section key={skill.id} className={styles.providerHeading}>
      <div><h3>{skill.id} <small>v{skill.version} · {skill.source === 'agent' ? 'AI 创建' : skill.source === 'local' ? '个人' : '内置'} · {skill.enabled ? '已启用' : '已停用'}</small></h3><p>{skill.description}</p></div>
      <div className={styles.urlRow}>
        <Button disabled={!!busy || !!editing || !!importing} onClick={() => void edit(async () => ({ initial: await window.cloudhelm.readSkill(skill), ref: skill }))}>{skill.source ? '编辑' : '查看'}</Button>
        <Button disabled={!!busy} onClick={() => void toggle(skill)}>{busy === skill.id ? '保存中…' : skill.enabled ? '停用' : '启用'}</Button>
      </div>
    </section>)}
    <p className={styles.hint}>停用后不能再附加；已发送的内容不会从历史中撤回。你也可以在对话中请 AI 创建技能，再来此审核。</p>
  </div>;
}
