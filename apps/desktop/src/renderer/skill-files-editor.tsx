import { useId, useRef, useState } from 'react';
import type { SkillFile } from '@cloudhelm/contracts';
import { Button, Icon } from './ui/index.js';
import { errorMessage } from './error-presentation.js';
import styles from './extension-settings.module.css';

const FILES_MAX = 32;
const FILE_MAX = 128 * 1024;
const TEXT_MAX = 512 * 1024;
const scriptExtension = /\.(?:py|sh|bash|zsh|ps1|bat|cmd|mjs|cjs|js|ts|rb|pl|lua)$/iu;
const pathKey = (path: string) => path.normalize('NFC').toLowerCase();

export function SkillFilesEditor({ files, disabled, onChange, onLoadingChange }: {
  files: SkillFile[]; disabled: boolean; onChange(files: SkillFile[]): void; onLoadingChange(loading: boolean): void;
}): React.JSX.Element {
  const [selected, select] = useState<number>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const lock = useRef(false);
  const heading = useId();
  const file = selected === undefined ? undefined : files[selected];
  function patch(update: Partial<SkillFile>): void {
    onChange(files.map((item, index) => index === selected ? { ...item, ...update } : item));
  }

  async function addLocal(picked: File[]): Promise<void> {
    if (lock.current || disabled) return;
    lock.current = true; setError(''); setLoading(true); onLoadingChange(true);
    try {
      if (files.length + picked.length > FILES_MAX || picked.some((item) => item.size > FILE_MAX))
        throw new Error('最多 32 个附属文件，单个文件不超过 128 KB');
      const encoder = new TextEncoder();
      const currentBytes = files.reduce((sum, item) => sum + encoder.encode(item.content).byteLength, 0);
      if (currentBytes + picked.reduce((sum, item) => sum + item.size, 0) > TEXT_MAX) throw new Error('附属文件总量不能超过 512 KB');
      const seen = new Set(files.map(({ path }) => pathKey(path)));
      const decoded: SkillFile[] = [];
      for (const item of picked) {
        let content: string;
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(await item.arrayBuffer());
          if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(content)) throw new Error('Invalid text');
        } catch { throw new Error(`${item.name} 不是有效的 UTF-8 文本`); }
        const path = `${scriptExtension.test(item.name) ? 'scripts' : 'references'}/${item.name}`;
        if (seen.has(pathKey(path))) throw new Error(`${path} 已存在；请先修改已有文件的路径或选择其他文件`);
        decoded.push({ path, content }); seen.add(pathKey(path));
      }
      onChange([...files, ...decoded]); select(files.length);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setLoading(false); onLoadingChange(false); }
  }

  const limited = files.length >= FILES_MAX;
  return <section className={styles.skillSection} aria-labelledby={heading} aria-busy={loading}>
    <header><h3 id={heading}>附属文件 <small>选填</small></h3><small>{files.length} / {FILES_MAX}</small></header>
    <p className={styles.fieldHint}>上传脚本、模板或参考资料，然后在指令里引用相对路径，例如 <code>scripts/check.py</code>。文件不会在保存时执行。</p>
    <input ref={picker} type="file" hidden multiple disabled={disabled || loading || limited} onChange={(event) => {
      const picked = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = '';
      if (picked.length) void addLocal(picked);
    }} />
    {files.length > 0 && <div className={styles.attachmentList} role="group" aria-label="选择附属文件">
      {files.map((item, index) => <Button key={index} size="compact" variant="ghost" aria-pressed={selected === index}
        disabled={disabled || loading} onClick={() => select(index)} title={item.path || '未命名文本'}>
        <Icon name="file" size={14} /><span>{item.path || '未命名文本'}</span><Icon name="chevron" size={12} />
      </Button>)}
    </div>}
    <div className={styles.attachmentActions} data-empty={files.length === 0}>
      <div className={styles.actions}>
        <Button size="compact" disabled={disabled || loading || limited} onClick={() => picker.current?.click()}>
          <Icon name="attach" size={14} />上传文件
        </Button>
        <Button size="compact" variant="ghost" disabled={disabled || loading || limited} onClick={() => {
          setError(''); onChange([...files, { path: '', content: '' }]); select(files.length);
        }}><Icon name="plus" size={14} />新建文本</Button>
      </div>
      <small>UTF-8 文本 · 单文件 ≤ 128 KB · 总计 ≤ 512 KB</small>
    </div>
    {loading && <p className={styles.fieldHint} role="status">正在读取附属文件…</p>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {file && <div className={styles.attachmentEditor}>
      <label className={styles.fieldGroup}><span>相对路径</span><input value={file.path} required maxLength={200} spellCheck={false}
        disabled={disabled || loading} placeholder="例如 scripts/check.py 或 references/checklist.md"
        onChange={(event) => patch({ path: event.target.value })} /></label>
      <label className={styles.fieldGroup}><span>文件内容</span><textarea value={file.content} rows={5} spellCheck={false}
        disabled={disabled || loading} onChange={(event) => patch({ content: event.target.value })} /></label>
      <Button size="compact" variant="ghost" className={styles.removeAttachment} disabled={disabled || loading}
        onClick={() => { onChange(files.filter((_, index) => index !== selected)); select(undefined); }}>
        <Icon name="trash" size={13} />移除此文件
      </Button>
    </div>}
  </section>;
}
