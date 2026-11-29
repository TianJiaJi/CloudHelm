import { useRef, useState } from 'react';
import type { McpConnectorDraft } from '@cloudhelm/contracts';
import { Button } from './ui/index.js';
import styles from './model-settings.module.css';

const examples = {
  URL: 'https://docs.example.com/mcp',
  Codex: 'codex mcp add docs --url https://docs.example.com/mcp',
  JSON: JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://docs.example.com/mcp' } } }, null, 2)
} as const;

export function McpImportPanel({ close, useDraft }: { close(): void; useDraft(draft: McpConnectorDraft): void }): React.JSX.Element {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<McpConnectorDraft[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const revision = useRef(0);
  function change(value: string): void { revision.current++; setText(value); setPreview([]); setError(''); }
  return <section aria-label="从配置添加 MCP" className={styles.fields}>
    <div className={styles.providerHeading}><div><h3>从配置添加</h3><p>粘贴服务器地址、添加命令或配置 JSON。先预览，再挑选一条保存；预览不会联网。</p></div>
      <Button onClick={close}>关闭</Button></div>
    <div className={styles.urlRow}>{Object.entries(examples).map(([name, value]) => <Button key={name} onClick={() => change(value)}>{name} 示例</Button>)}</div>
    <label>MCP 原始配置<textarea aria-label="MCP 原始配置" value={text} rows={9} maxLength={24000} spellCheck={false}
      style={{ display: 'block', width: '100%', fontFamily: 'monospace' }} placeholder={examples.JSON} onChange={(event) => change(event.target.value)} /></label>
    <Button disabled={busy || !text.trim()} onClick={async () => {
      const token = revision.current; setBusy(true); setError('');
      try { const candidates = await window.cloudhelm.previewMcpConfig(text); if (revision.current === token) setPreview(candidates); }
      catch (cause) { if (revision.current === token) setError(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': Error: /u, '') : '无法解析配置'); }
      finally { setBusy(false); }
    }}>{busy ? '正在解析…' : '解析并预览'}</Button>
    {error && <p role="alert">{error}</p>}
    {preview.map((item, index) => <div key={`${item.endpoint}:${index}`} className={styles.providerHeading}>
      <div><strong>{item.label}</strong><p>{item.endpoint}</p></div><Button onClick={() => useDraft(item)}>使用此配置</Button>
    </div>)}
    <p className={styles.hint}>仅导入声明式 HTTPS 配置。不会执行命令、读取环境变量或保存配置中的凭据。</p>
  </section>;
}
