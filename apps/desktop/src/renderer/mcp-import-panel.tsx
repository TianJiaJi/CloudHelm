import { useRef, useState } from 'react';
import type { McpConnectorDraft, McpConnectorView } from '@cloudhelm/contracts';
import { Button } from './ui/index.js';
import { errorMessage } from './error-presentation.js';
import { SettingsModal } from './settings-modal.js';
import styles from './extension-settings.module.css';

const example = JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://docs.example.com/mcp' },
  local: { command: 'npx', args: ['-y', 'mcp-server-example'] } } }, null, 2);
const MAX_BYTES = 24_000;

export function McpImportPanel({ close, connectors, changed }: {
  close(): void; connectors: McpConnectorView[]; changed(next: McpConnectorView[]): void;
}): React.JSX.Element {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<McpConnectorDraft[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [saved, setSaved] = useState<{ index: number; id: string }[]>([]);
  const [results, setResults] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  function change(value: string): void { setText(value); setPreview([]); setSelected([]); setSaved([]); setResults({}); setError(''); }
  async function run(work: () => Promise<void>): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try { await work(); } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); lock.current = false; }
  }
  async function save(): Promise<void> {
    let current = connectors;
    const imported = [...saved];
    const reports: Record<number, string> = {};
    for (const index of selected) {
      const draft = preview[index]!;
      try {
        const before = new Set(current.map(({ id }) => id));
        current = await window.cloudhelm.updateMcpSettings({ kind: 'add', draft: { ...draft, enabled: false } });
        changed(current);
        const added = current.find(({ id, label, kind }) => !before.has(id) && label === draft.label && kind === draft.kind);
        if (added) imported.push({ index, id: added.id });
        reports[index] = '已保存 · 未启用';
      } catch (cause) { reports[index] = errorMessage(cause); }
    }
    setSaved(imported); setSelected(selected.filter((index) => !imported.some((item) => item.index === index)));
    setResults((previous) => ({ ...previous, ...reports }));
  }
  async function testSaved(): Promise<void> {
    const reports: Record<number, string> = {};
    for (const { index, id } of saved) {
      try {
        const next = await window.cloudhelm.updateMcpSettings({ kind: 'discover', id });
        changed(next);
        reports[index] = `测试通过 · ${next.find((item) => item.id === id)?.tools.length ?? 0} 个工具`;
      } catch (cause) { reports[index] = errorMessage(cause); }
    }
    changed(await window.cloudhelm.listMcpConnectors());
    setResults((previous) => ({ ...previous, ...reports }));
  }
  return <SettingsModal title="批量导入 MCP" subtitle="粘贴配置或选择本地配置文件。导入项默认停用，不会自动连接。" close={close} busy={busy}>
    <div className={styles.form}>
      <label>读取本地配置<input type="file" accept=".json,.jsonc,.toml,.yaml,.yml,.txt" disabled={busy} onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void run(async () => { if (file.size > MAX_BYTES) throw new Error('配置文件不能超过 24 KB'); change(await file.text()); });
      }} /></label>
      <label>原始配置<textarea value={text} rows={9} maxLength={MAX_BYTES} spellCheck={false} placeholder={example} disabled={busy}
        onChange={(event) => change(event.target.value)} /></label>
    </div>
    <p className={styles.hint}>支持 JSON / JSONC（mcpServers、servers、OpenCode mcp / mcp.servers 或裸映射）、YAML、Codex TOML、URL，以及受支持的添加命令。OpenCode 的 environment、disabled、timeout 等字段会归一化或忽略；OAuth 认证服务器暂不支持导入。旧版 SSE 不会当作 Streamable HTTP 导入。</p>
    <div className={styles.actions}>
      <Button disabled={busy} onClick={() => change(example)}>填入示例</Button>
      <Button disabled={busy || !text.trim() || !!saved.length} onClick={() => void run(async () => {
        const next = await window.cloudhelm.previewMcpConfig(text);
        setPreview(next); setSelected(next.map((_item, index) => index)); setResults({});
      })}>解析并预览</Button>
    </div>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    <div className={styles.previewList}>
      {preview.map((item, index) => {
        const alreadySaved = saved.some((record) => record.index === index);
        return <label key={index}><input type="checkbox" disabled={busy || alreadySaved} checked={alreadySaved || selected.includes(index)}
          onChange={(event) => setSelected(event.target.checked ? [...selected, index] : selected.filter((value) => value !== index))} />
          <span><strong>{item.label}</strong><small>{item.kind === 'http' ? item.url : [item.command, ...(item.args ?? [])].join(' ')}
            {results[index] && <> · {results[index]}</>}</small></span></label>;
      })}
    </div>
    {saved.length > 0 && <p className={styles.hint}>测试会实际启动已导入的本地进程或连接服务器。请确认配置来源可信；测试不会调用工具。</p>}
    <div className={styles.actions}>
      <Button disabled={busy} onClick={close}>{saved.length ? '完成' : '取消'}</Button>
      {preview.length > 0 && <Button disabled={busy || !selected.length} variant="primary" onClick={() => void run(save)}>保存所选（{selected.length}）</Button>}
      {saved.length > 0 && <Button disabled={busy} onClick={() => void run(testSaved)}>测试已导入项（{saved.length}）</Button>}
      {busy && <span role="status">处理中…</span>}
    </div>
  </SettingsModal>;
}
