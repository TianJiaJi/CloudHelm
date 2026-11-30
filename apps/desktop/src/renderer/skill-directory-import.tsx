import { useState } from 'react';
import type { SkillImportScanView } from '@cloudhelm/contracts';
import { Button } from './ui/index.js';
import styles from './model-settings.module.css';

interface ImportOutcome { name: string; ok: boolean; message?: string }

/** Phase-2 directory import (W2b): multi-select over the phase-1 scan, then
 * one readSkillCandidates round trip and a batch writeSkill per selected
 * skill. The main-process scan session is released when the dialog closes. */
export function SkillDirectoryImport({ scan, close, changed }: {
  scan: SkillImportScanView; close(): void; changed(): void;
}): React.JSX.Element {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(scan.candidates.map((candidate) => candidate.name)));
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<ImportOutcome[]>();
  const [error, setError] = useState('');
  function toggle(name: string, checked: boolean): void {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(name); else next.delete(name);
      return next;
    });
  }
  function finish(): void {
    void window.cloudhelm.cancelSkillImport(scan.scanId);
    close();
  }
  async function run(): Promise<void> {
    if (busy || outcomes || !selected.size) return;
    setBusy(true); setError('');
    try {
      const names = scan.candidates.filter((candidate) => selected.has(candidate.name)).map((candidate) => candidate.name);
      const entries = await window.cloudhelm.readSkillCandidates(scan.scanId, names);
      const results: ImportOutcome[] = [];
      for (const entry of entries) {
        if (!entry.draft) { results.push({ name: entry.name, ok: false, message: entry.error ?? '读取失败' }); continue; }
        const warnings = entry.warnings.length ? `（${entry.warnings.join('；')}）` : '';
        try {
          await window.cloudhelm.writeSkill({ kind: 'save', draft: entry.draft });
          results.push({ name: entry.name, ok: true, message: warnings || undefined });
        } catch (cause) {
          results.push({ name: entry.name, ok: false, message: `${cause instanceof Error ? cause.message : '写入失败'}${warnings}` });
        }
      }
      setOutcomes(results);
      if (results.some((result) => result.ok)) changed();
    } catch (cause) { setError(cause instanceof Error ? cause.message : '导入未完成'); }
    finally { setBusy(false); }
  }
  return <section aria-label="导入技能目录" className={styles.fields}>
    <h3>{scan.mode === 'single' ? '导入技能' : `导入技能仓库（共 ${scan.candidates.length} 个）`}</h3>
    {!!scan.warnings.length && <p className={styles.hint}>{scan.warnings.join('；')}</p>}
    {!outcomes && <p className={styles.hint}>勾选要导入的技能；附属文本文件会一并保存，二进制、超大或无效文件自动跳过。同名技能需先删除或改名。</p>}
    {outcomes
      ? <ul style={{ listStyle: 'none', padding: 0 }}>
        {outcomes.map((result) => <li key={result.name}>
          <strong>{result.name}</strong> · {result.ok ? '已导入' : `未导入${result.message ? `：${result.message}` : ''}`}
        </li>)}
      </ul>
      : <ul style={{ listStyle: 'none', padding: 0 }}>
        {scan.candidates.map((candidate) => <li key={candidate.name} style={{ marginBottom: '0.75rem' }}>
          <label><input type="checkbox" checked={selected.has(candidate.name)}
            onChange={(event) => toggle(candidate.name, event.target.checked)} /> <strong>{candidate.name}</strong></label>
          <p style={{ margin: 0 }}>{candidate.description}</p>
          <p className={styles.hint} style={{ margin: 0 }}>
            附属文件 {candidate.fileCount} 个 · 约 {Math.max(1, Math.round(candidate.totalBytes / 1024))} KB
            {!!candidate.warnings.length && ` · ${candidate.warnings.join('；')}`}
          </p>
        </li>)}
      </ul>}
    {error && <p role="alert">{error}</p>}
    <div className={styles.urlRow}>
      {!outcomes && <Button variant="primary" disabled={busy || !selected.size} onClick={() => void run()}>导入所选技能</Button>}
      <Button disabled={busy} onClick={finish}>{outcomes ? '关闭' : '取消'}</Button>
    </div>
  </section>;
}
