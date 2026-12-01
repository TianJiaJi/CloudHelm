import { useEffect, useRef, useState } from 'react';
import type { SkillDraftInput, SkillImportDraftView, SkillImportScanView } from '@cloudhelm/contracts';
import { Button } from './ui/index.js';
import { errorMessage } from './error-presentation.js';
import { SettingsModal } from './settings-modal.js';
import { SkillDocumentPreview } from './skill-document-preview.js';
import styles from './extension-settings.module.css';

export function SkillDirectoryImport({ scan, close, changed, edit }: {
  scan: SkillImportScanView; close(): void; changed(): void; edit(draft: SkillDraftInput): void;
}): React.JSX.Element {
  const [selected, setSelected] = useState(() => scan.candidates.map(({ name }) => name));
  const [review, setReview] = useState<SkillImportDraftView[]>();
  const [confirmed, confirm] = useState(false);
  const [outcomes, setOutcomes] = useState<{ name: string; ok: boolean; message?: string }[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);

  useEffect(() => () => { void window.cloudhelm.cancelSkillImport(scan.scanId).catch(() => {}); }, [scan.scanId]);

  async function run(work: () => Promise<void>): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try { await work(); } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(false); }
  }
  async function save(): Promise<void> {
    if (!review || !confirmed) return;
    const result = [];
    for (const entry of review) {
      if (!entry.draft) continue;
      try {
        await window.cloudhelm.writeSkill({ kind: 'save', draft: entry.draft });
        result.push({ name: entry.name, ok: true });
      } catch (cause) { result.push({ name: entry.name, ok: false, message: errorMessage(cause) }); }
    }
    setOutcomes(result);
    if (result.some(({ ok }) => ok)) changed();
  }
  const valid = review?.filter(({ draft }) => draft) ?? [];
  return <SettingsModal title={scan.mode === 'single' ? '审核导入技能' : `导入技能包 · ${scan.candidates.length} 个技能`}
    subtitle="浏览指令和附属文件后再安装。导入不会执行任何脚本。" close={close} busy={busy} footer={<>
      {review && !outcomes && <Button className={styles.footerAside} variant="ghost" disabled={busy} onClick={() => { setReview(undefined); confirm(false); }}>返回选择</Button>}
      <Button disabled={busy} onClick={close}>{outcomes ? '完成' : '取消'}</Button>
      {!review && <Button variant="primary" disabled={busy || !selected.length} onClick={() => void run(async () => {
        setReview(await window.cloudhelm.readSkillCandidates(scan.scanId, selected)); confirm(false);
      })}>{busy ? '读取中…' : '预览所选'}</Button>}
      {review && !outcomes && <Button variant="primary" disabled={busy || !confirmed || !valid.length} onClick={() => void run(save)}>导入已审核技能（{valid.length}）</Button>}
    </>}>
    {!!scan.warnings.length && <details><summary>扫描提示（{scan.warnings.length}）</summary>
      <ul>{scan.warnings.map((note, index) => <li key={index}>{note}</li>)}</ul>
    </details>}
    {!review && <div className={styles.previewList}>{scan.candidates.map((item) => <label key={item.name}>
      <input type="checkbox" checked={selected.includes(item.name)} disabled={busy}
        onChange={(event) => setSelected(event.target.checked ? [...selected, item.name] : selected.filter((name) => name !== item.name))} />
      <span><strong>{item.name}</strong><small>{item.description} · 附属文件 {item.fileCount} 个</small></span></label>)}</div>}
    {review && !outcomes && <div className={styles.previewList}>{review.map((entry) => <details key={entry.name} open={review.length === 1}>
      <summary><strong>{entry.name}</strong>{entry.draft ? ` · ${entry.draft.files?.length ?? 0} 个附属文件` : ' · 读取失败'}</summary>
      {entry.error && <p role="alert" className={styles.error}>{entry.error}</p>}
      {entry.draft && <SkillDocumentPreview draft={entry.draft} />}
      {entry.warnings.length > 0 && <ul className={styles.hint}>{entry.warnings.map((note, index) => <li key={index}>{note}</li>)}</ul>}
      {entry.draft && review.length === 1 && <Button disabled={busy} onClick={() => edit(entry.draft!)}>修改名称、指令或附件</Button>}
    </details>)}</div>}
    {outcomes && <ul>{outcomes.map((entry) => <li key={entry.name}>{entry.name} · {entry.ok ? '已导入' : `未导入：${entry.message}`}</li>)}</ul>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {!!valid.length && !outcomes && <label className={styles.inlineCheck}><input type="checkbox" checked={confirmed} disabled={busy}
      onChange={(event) => confirm(event.target.checked)} />我已检查将导入的指令与附属文件</label>}
  </SettingsModal>;
}
