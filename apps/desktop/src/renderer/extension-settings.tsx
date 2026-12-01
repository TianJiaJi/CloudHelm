import { useEffect, useRef, useState } from 'react';
import type { SkillDraftView, SkillView } from '@cloudhelm/contracts';
import { errorMessage } from './error-presentation.js';
import { Button, Icon, SegmentedControl, type SegmentedOption } from './ui/index.js';
import { SkillDraftReview, skillOriginLabel } from './skill-draft-review.js';
import { skillInvocationLabel } from './skill-document-preview.js';
import { SkillLibraryEditor, newSkill, type SkillEditState } from './skill-library-editor.js';
import { SkillImportDialog } from './skill-import-dialog.js';
import styles from './extension-settings.module.css';

type Filter = 'all' | 'built-in' | 'personal' | 'review';
function origin(skill: SkillView): string { return skill.source === 'agent' ? 'AI 创建' : skill.source === 'local' ? '个人' : '内置'; }

export function SkillsSettings(): React.JSX.Element {
  const [items, setItems] = useState<SkillView[]>();
  const [drafts, setDrafts] = useState<SkillDraftView[]>([]);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState('');
  const [reviewError, setReviewError] = useState('');
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<SkillEditState>();
  const [importing, setImporting] = useState(false);
  const [review, setReview] = useState<SkillDraftView>();
  const lock = useRef(false);
  const changed = () => setRevision((value) => value + 1);

  useEffect(() => {
    let active = true;
    void Promise.all([window.cloudhelm.listSkills(), window.cloudhelm.listSkillDrafts()]).then(([next, pending]) => {
      if (active) { setItems(next); setDrafts(pending); setError(''); }
    }).catch((cause) => { if (active) setError(errorMessage(cause)); });
    return () => { active = false; };
  }, [revision]);

  async function update(id: string, action: () => Promise<void>, showError = setError): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy(id); showError('');
    try { await action(); }
    catch (cause) { showError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(undefined); }
  }

  const matches = ({ id, description }: { id: string; description: string }) =>
    `${id} ${description}`.toLowerCase().includes(query.trim().toLowerCase());
  const matched = items?.filter((item) => matches(item) && (filter === 'all' || (filter === 'personal' ? !!item.source : !item.source)));
  const reviewList = drafts.filter(matches);
  const filters: SegmentedOption<Filter>[] = [{ value: 'all', label: `全部 ${items?.length ?? 0}` }, { value: 'built-in', label: '内置' },
    { value: 'personal', label: '个人与 AI' }, { value: 'review', label: `待审核 ${drafts.length}` }];

  return <div className={`${styles.panel} ${styles.skillsPanel}`} role="tabpanel" id="model-panel-skills" aria-labelledby="model-tab-skills">
    <div className={styles.content}>
      <header className={styles.heading}><div><h2>技能库</h2><p>管理可复用的指令与附属文件。AI 按需读取启用的技能；也可在聊天框「+ → 技能」为单条消息添加。</p></div></header>
      <div className={styles.toolbar}>
        <input type="search" aria-label="搜索技能库" placeholder="搜索技能…" value={query} onChange={(event) => setQuery(event.target.value)} />
        <Button title="刷新技能" aria-label="刷新技能" disabled={!!busy} onClick={changed}><Icon name="refresh" size={14} /></Button>
        <Button disabled={!!busy} onClick={() => setEditing(newSkill())}>新建技能</Button>
        <Button disabled={!!busy} onClick={() => setImporting(true)} variant="primary"><Icon name="plus" size={14} />添加技能包</Button>
      </div>
      <div className={styles.skillFilters}>
        <SegmentedControl<Filter> ariaLabel="技能库筛选" value={filter} onValueChange={setFilter} options={filters} />
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.list} aria-label={filter === 'review' ? '待审核技能' : '已发布技能'}>
        {filter === 'review' ? <>
          {reviewList.map((draft) => <div key={draft.digest} className={styles.skillRow}>
            <span className={styles.rowIcon}><Icon name="shield" size={17} /></span>
            <span className={styles.identity}><strong>{draft.id}</strong><small title={draft.description}>{skillOriginLabel(draft.origin)} · {draft.description}</small></span>
            <span className={styles.badge}>{draft.files?.length ?? 0} 个附属文件</span>
            <Button disabled={!!busy} onClick={() => { setReview(draft); setReviewError(''); }}>审核</Button>
          </div>)}
          {!reviewList.length && <div className={styles.empty}>{query ? '没有匹配的草案。' : '暂无待审核草案。可在对话里请 AI 为你起草技能。'}</div>}
        </> : <>
          {matched?.map((skill) => <div key={skill.id} className={styles.skillRow}>
            <span className={styles.rowIcon}><Icon name="file" size={17} /></span>
            <span className={styles.identity}><strong>{skill.id}</strong><small title={skill.description}>{skill.description}</small></span>
            <span className={styles.badge}>{origin(skill)} · v{skill.version} · {skillInvocationLabel(skill)}</span>
            <div className={styles.actions}>
              <Button disabled={!!busy} onClick={() => void update(skill.id, async () => {
                setEditing({ initial: await window.cloudhelm.readSkill(skill), ref: skill });
              })}>{skill.source ? '编辑' : '查看'}</Button>
              <input type="checkbox" role="switch" aria-label={`启用 ${skill.id}`} checked={skill.enabled} disabled={!!busy}
                onChange={(event) => { const enabled = event.target.checked; void update(skill.id, async () => {
                  const { id, version, digest } = skill;
                  await window.cloudhelm.setSkillEnabled({ id, version, digest }, enabled);
                  setItems((list) => list?.map((item) => item.id === id ? { ...item, enabled } : item));
                }); }} />
            </div>
          </div>)}
          {!matched?.length && <div className={styles.empty}>{!items ? (error ? '无法读取技能库' : '正在读取技能库…') : '没有匹配的技能。'}</div>}
        </>}
      </div>
      <p className={styles.hint}>技能不授予执行权限。已交付的消息和已经启动的子代理不会因停用而撤回。</p>
    </div>
    {importing && <SkillImportDialog close={() => setImporting(false)} changed={changed} edit={(initial) => { setImporting(false); setEditing({ initial, imported: true }); }} />}
    {editing && <SkillLibraryEditor entry={editing} close={() => setEditing(undefined)} changed={changed} />}
    {review && <SkillDraftReview draft={review} busy={!!busy} close={() => setReview(undefined)} error={reviewError}
      decide={(approve) => update(review.id, async () => {
        const { id, taskId, digest } = review;
        await window.cloudhelm.decideSkillDraft({ id, taskId, digest, approve });
        setReview(undefined); changed();
      }, setReviewError)} />}
  </div>;
}
