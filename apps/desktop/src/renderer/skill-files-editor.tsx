import type { SkillFile } from '@cloudhelm/contracts';
import { Button } from './ui/index.js';
import styles from './model-settings.module.css';

/** Attachment editor for personal skills (W2b): every file is reviewed text,
 * stored with the skill and materialized only inside subagent workspaces. */
export function SkillFilesEditor({ files, readOnly, onChange }: {
  files: SkillFile[]; readOnly: boolean; onChange(files: SkillFile[]): void;
}): React.JSX.Element | null {
  if (readOnly) {
    if (!files.length) return null;
    return <details><summary>附属文件（{files.length}）</summary>
      <ul style={{ margin: 0 }}>{files.map((file) => <li key={file.path}>{file.path}</li>)}</ul>
    </details>;
  }
  return <fieldset className={styles.fields}>
    <legend>附属文件（{files.length}，最多 32 个）</legend>
    <p className={styles.hint}>随技能一并保存，发布后仅物化到子代理工作区，不会自动执行；单文件 ≤128 KB，总量 ≤512 KB，仅支持 UTF-8 文本。</p>
    {files.map((file, index) => <div key={index} style={{ marginBottom: '0.75rem' }}>
      <label>相对路径（如 scripts/run.py）<input value={file.path} maxLength={200} spellCheck={false}
        onChange={(event) => onChange(files.map((item, position) => position === index ? { ...item, path: event.target.value } : item))} /></label>
      <label>内容<textarea value={file.content} rows={4} spellCheck={false} style={{ display: 'block', width: '100%', fontFamily: 'monospace' }}
        onChange={(event) => onChange(files.map((item, position) => position === index ? { ...item, content: event.target.value } : item))} /></label>
      <Button onClick={() => onChange(files.filter((_, position) => position !== index))}>移除文件</Button>
    </div>)}
    <Button disabled={files.length >= 32} onClick={() => onChange([...files, { path: '', content: '' }])}>添加附属文件</Button>
  </fieldset>;
}
