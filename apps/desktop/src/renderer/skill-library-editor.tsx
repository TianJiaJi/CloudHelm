import { useId, useRef, useState } from 'react';
import type { SkillDraftInput, SkillView } from '@cloudhelm/contracts';
import { Button, Icon } from './ui/index.js';
import { errorMessage } from './error-presentation.js';
import { SkillFilesEditor } from './skill-files-editor.js';
import { SkillDocumentPreview } from './skill-document-preview.js';
import { SettingsModal } from './settings-modal.js';
import styles from './extension-settings.module.css';

export type SkillEditState = { initial: SkillDraftInput; ref?: SkillView; imported?: boolean };
export const newSkill = (): SkillEditState => ({ initial: { id: '', description: '', body: '' } });
const example: SkillDraftInput = {
  id: 'release-checklist',
  description: '准备发布或评审发布计划时，核对版本、配置和回滚准备。',
  body: '## 操作步骤\n1. 用只读方式确认当前版本和目标版本。\n2. 检查配置、备份与回滚条件，标记未核实的信息。\n3. 不执行发布。\n\n## 输出格式\n用表格列出「检查项 / 证据 / 结论」，最后给出待确认项。'
};

export function SkillLibraryEditor({ entry, close, changed }: { entry: SkillEditState; close(): void; changed(): void }): React.JSX.Element {
  const [draft, setDraft] = useState(entry.initial);
  const [busy, setBusy] = useState(false);
  const [readingFiles, setReadingFiles] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const formId = useId();
  const readOnly = !!entry.ref && !entry.ref.source;
  const waiting = busy || readingFiles;
  const title = readOnly ? entry.initial.id : entry.ref ? '编辑技能' : entry.imported ? '核对导入的技能' : '新建技能';
  const subtitle = readOnly ? '内置技能 · 只读' : entry.imported ? '保存前请核对指令、使用方式和附属文件。'
    : '技能是一份可复用的操作指南：先写清何时使用，再说明 AI 要做什么。';
  const canFillExample = !entry.ref && !entry.imported && !draft.id && !draft.description && !draft.body;
  const patch = (value: Partial<SkillDraftInput>) => setDraft((current) => ({ ...current, ...value }));

  async function save(remove: boolean): Promise<void> {
    if (lock.current || readOnly || readingFiles) return;
    lock.current = true; setBusy(true); setError('');
    try {
      if (remove && entry.ref) await window.cloudhelm.writeSkill({ kind: 'delete', expected: entry.ref });
      else if (!remove) await window.cloudhelm.writeSkill({ kind: 'save', draft, expected: entry.ref });
      changed(); close();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(false); }
  }

  return <SettingsModal title={title} subtitle={subtitle} close={close} busy={waiting} footer={readOnly ? <Button onClick={close}>关闭</Button> : <>
    {entry.ref?.source && <Button className={styles.footerAside} variant="ghost" disabled={waiting}
      onClick={() => setDeleting((value) => !value)}><Icon name="trash" size={14} />{deleting ? '取消删除' : '删除技能'}</Button>}
    <Button disabled={waiting} onClick={close}>取消</Button>
    {deleting ? <Button disabled={waiting} variant="primary" onClick={() => void save(true)}>确认删除技能</Button>
      : <Button type="submit" form={formId} variant="primary" disabled={waiting}>{busy ? '保存中…' : '保存技能'}</Button>}
  </>}>
    {readOnly ? <SkillDocumentPreview draft={draft} /> : <form id={formId} className={styles.form} onSubmit={(event) => {
      event.preventDefault(); if (!deleting) void save(false);
    }}>
      <section className={styles.skillSection} aria-labelledby={`${formId}-definition`}>
        <header><h3 id={`${formId}-definition`}>技能定义</h3>
          {canFillExample && <Button size="compact" disabled={busy} onClick={() => patch(example)}><Icon name="file" size={13} />填入示例</Button>}</header>
        <div className={styles.definitionGrid}>
          <div>
            <label className={styles.fieldGroup}>
              <span>技能名称</span>
              <input data-modal-focus value={draft.id} readOnly={!!entry.ref} required maxLength={48} pattern="[a-z][a-z0-9]*(?:-[a-z0-9]+)*"
                placeholder="release-checklist" disabled={busy} onChange={(event) => patch({ id: event.target.value })} aria-describedby={`${formId}-name-help`} />
            </label>
            <p id={`${formId}-name-help`} className={styles.fieldHint}>小写字母开头，可用数字和连字符。</p>
          </div>
          <div>
            <label className={styles.fieldGroup}>
              <span>使用场景</span>
              <input value={draft.description} required maxLength={500} disabled={busy}
                placeholder="例如：准备发布时，核对版本与回滚准备。"
                onChange={(event) => patch({ description: event.target.value })} aria-describedby={`${formId}-trigger-help`} />
            </label>
            <p id={`${formId}-trigger-help`} className={styles.fieldHint}>说清何时使用、解决什么问题。AI 用它判断是否要读取指令。</p>
          </div>
        </div>
        <label className={styles.fieldGroup}>
          <span>指令 <small>Markdown</small></span>
          <textarea value={draft.body} required rows={6} maxLength={32768} spellCheck={false} disabled={busy}
            placeholder={'## 操作步骤\n1. 说明需要检查或处理什么。\n\n## 输出格式\n说明结果如何呈现。'}
            onChange={(event) => patch({ body: event.target.value })} aria-describedby={`${formId}-body-help`} />
        </label>
        <p id={`${formId}-body-help`} className={styles.fieldHint}>写下操作步骤、限制和期望输出。如果要使用附件，在这里引用它的相对路径。</p>
      </section>
      <section className={styles.skillSection} aria-labelledby={`${formId}-usage`}>
        <header><h3 id={`${formId}-usage`}>使用方式</h3><small>可同时开启</small></header>
        <div className={styles.optionList}>
          <label className={styles.skillOption}>
            <span><strong id={`${formId}-manual`}>手动添加</strong><small id={`${formId}-manual-help`}>在聊天输入框点「+ → 技能」，选中后发送；只用于这条消息。</small></span>
            <input type="checkbox" role="switch" checked={draft.userInvocable !== false} disabled={busy}
              aria-labelledby={`${formId}-manual`} aria-describedby={`${formId}-manual-help`}
              onChange={(event) => patch({ userInvocable: event.target.checked })} />
          </label>
          <label className={styles.skillOption}>
            <span><strong id={`${formId}-auto`}>AI 按需选择</strong><small id={`${formId}-auto-help`}>任务符合使用场景时，AI 可以主动读取。不符合时不会把全文加入对话。</small></span>
            <input type="checkbox" role="switch" checked={!draft.disableModelInvocation} disabled={busy}
              aria-labelledby={`${formId}-auto`} aria-describedby={`${formId}-auto-help`}
              onChange={(event) => patch({ disableModelInvocation: !event.target.checked })} />
          </label>
        </div>
        {draft.userInvocable === false && draft.disableModelInvocation && <p className={styles.fieldHint} role="status">两项都关闭时，技能会保留在技能库，但不能在对话中调用。</p>}
      </section>
      <SkillFilesEditor files={draft.files ?? []} disabled={busy} onLoadingChange={setReadingFiles}
        onChange={(files) => patch({ files: files.length ? files : undefined })} />
      {deleting && <p role="status" className={styles.hint}>删除后，新消息将无法再使用此技能。已发送的内容不会从历史中移除。</p>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
    </form>}
  </SettingsModal>;
}
