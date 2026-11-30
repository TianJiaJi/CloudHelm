import { useEffect, useRef, useState } from 'react';
import type { McpConnectorDraft, McpConnectorView, McpSettingsAction, McpToolView } from '@cloudhelm/contracts';
import { errorMessage } from './error-presentation.js';
import { Button } from './ui/index.js';
import { McpImportPanel } from './mcp-import-panel.js';
import styles from './model-settings.module.css';

type DraftKind = 'stdio' | 'http';

function parseLines(text: string): string[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean);
}

function parseAssignments(text: string, separator: string): { values: Record<string, string>; skipped: number } {
  const values: Record<string, string> = {};
  let skipped = 0;
  for (const line of parseLines(text)) {
    const index = line.indexOf(separator);
    const name = index > 0 ? line.slice(0, index).trim() : '';
    const value = index >= 0 ? line.slice(index + 1).trim() : '';
    if (name && value) values[name] = value; else skipped++;
  }
  return { values, skipped };
}

function annotations(tool: McpToolView): string {
  const badges = [tool.readOnlyHint ? '只读' : '', tool.destructiveHint ? '破坏性' : '',
    tool.idempotentHint ? '幂等' : '', tool.openWorldHint ? '开放世界' : ''].filter(Boolean);
  return badges.length ? badges.join(' / ') : '无注解';
}

function connectorSummary(connector: McpConnectorView): string {
  if (connector.kind === 'stdio') {
    const command = [connector.command, ...(connector.args ?? [])].join(' ');
    const extras = [connector.envNames?.length ? `环境变量：${connector.envNames.join(', ')}` : '',
      connector.cwd ? `cwd: ${connector.cwd}` : ''].filter(Boolean).join(' · ');
    return extras ? `${command} · ${extras}` : command;
  }
  return connector.url + (connector.headerNames?.length ? ` · 请求头：${connector.headerNames.join(', ')}` : '');
}

export function McpSettings(): React.JSX.Element {
  const [connectors, setConnectors] = useState<McpConnectorView[]>();
  const [kind, setKind] = useState<DraftKind>('http');
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const [headersText, setHeadersText] = useState('');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [envText, setEnvText] = useState('');
  const [cwd, setCwd] = useState('');
  const [busy, setBusy] = useState<McpSettingsAction['kind']>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [removing, setRemoving] = useState<string>();
  const [directMcp, setDirectMcp] = useState<boolean>();
  const lock = useRef(false);
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    let active = true;
    void window.cloudhelm.agentMcpSettings().then((value) => { if (active) setDirectMcp(value); })
      .catch(() => { if (active) setDirectMcp(false); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    let active = true;
    void window.cloudhelm.listMcpConnectors().then((value) => { if (active) { setConnectors(value); setError(''); } })
      .catch((cause: unknown) => { if (active) setError(errorMessage(cause)); });
    return () => { active = false; };
  }, [reload]);
  const envParsed = parseAssignments(envText, '=');
  const headersParsed = parseAssignments(headersText, ':');
  function draftFromForm(): McpConnectorDraft | '' {
    const name = label.trim();
    if (!name) return '';
    if (kind === 'stdio') {
      if (!command.trim()) return '';
      const args = parseLines(argsText);
      return { label: name, kind: 'stdio', command: command.trim(),
        ...(args.length ? { args } : {}), ...(Object.keys(envParsed.values).length ? { env: envParsed.values } : {}),
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}) };
    }
    if (!url.trim()) return '';
    return { label: name, kind: 'http', url: url.trim(),
      ...(Object.keys(headersParsed.values).length ? { headers: headersParsed.values } : {}) };
  }
  const draft = draftFromForm();
  // W4: optimistic flip, revert on failure; undefined (未载入/载入失败) keeps the toggle disabled.
  async function saveDirectMcp(enabled: boolean): Promise<void> {
    if (lock.current || directMcp === undefined || directMcp === enabled) return;
    lock.current = true; setError('');
    const previous = directMcp;
    setDirectMcp(enabled);
    try { await window.cloudhelm.saveAgentMcpSettings(enabled); }
    catch (cause) { setDirectMcp(previous); setError(errorMessage(cause)); }
    finally { lock.current = false; }
  }
  async function update(action: McpSettingsAction): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy(action.kind); setError('');
    try {
      setConnectors(await window.cloudhelm.updateMcpSettings(action));
      if (action.kind === 'add') { setLabel(''); setUrl(''); setHeadersText(''); setCommand(''); setArgsText(''); setEnvText(''); setCwd(''); }
      if (action.kind === 'remove') setRemoving(undefined);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(undefined); }
  }
  function useImported(item: McpConnectorDraft): void {
    setLabel(item.label);
    if (item.kind === 'stdio') {
      setKind('stdio'); setCommand(item.command); setArgsText((item.args ?? []).join('\n'));
      setEnvText(Object.entries(item.env ?? {}).map(([name, value]) => `${name}=${value}`).join('\n')); setCwd(item.cwd ?? '');
      setUrl(''); setHeadersText('');
    } else {
      setKind('http'); setUrl(item.url);
      setHeadersText(Object.entries(item.headers ?? {}).map(([name, value]) => `${name}: ${value}`).join('\n'));
      setCommand(''); setArgsText(''); setEnvText(''); setCwd('');
    }
    setImporting(false);
  }
  return <div className={styles.detail} role="tabpanel" id="model-panel-mcp" aria-labelledby="model-tab-mcp" aria-busy={!!busy}>
    <div className={styles.providerHeading}><div><h2>MCP</h2><p>添加 stdio（npx/uvx 型）或 HTTP(S) 连接器并审核工具。保存不联网、不启动命令；只有点击「发现工具」才会连接。</p></div>
      <Button onClick={() => setImporting((value) => !value)} aria-expanded={importing}>从配置添加</Button></div>
    {importing && <McpImportPanel close={() => setImporting(false)} useDraft={useImported} />}
    <p className={styles.hint}>HTTP 仅支持回环地址或 HTTPS；stdio 经本机命令启动。环境变量与请求头值加密保存在本机。工具注解由服务器声明，不是安全证明。</p>
    <label className={styles.field}><span>主代理直接使用 MCP</span>
      <input type="checkbox" aria-label="主代理直接使用 MCP" checked={directMcp ?? false}
        disabled={directMcp === undefined || !!busy} onChange={(event) => void saveDirectMcp(event.target.checked)} /></label>
    <p className={styles.hint}>开启后，新对话的主代理直接连接已启用的连接器（工具名以 mcp__ 开头）；关闭时经子代理使用 MCP。仅对新对话生效。</p>
    {error && <p role="alert">{error} {!connectors && <Button onClick={() => setReload((value) => value + 1)}>重新读取</Button>}</p>}
    {!connectors && !error && <p role="status">正在读取连接器…</p>}
    <form className={styles.fields} onSubmit={(event) => { event.preventDefault(); if (draft) void update({ kind: 'add', draft }); }}>
      <div className={styles.urlRow} role="group" aria-label="连接器类型">
        <Button type="button" aria-pressed={kind === 'http'} onClick={() => setKind('http')}>HTTP</Button>
        <Button type="button" aria-pressed={kind === 'stdio'} onClick={() => setKind('stdio')}>本地 stdio</Button>
      </div>
      <label className={styles.field}>连接器名称<input required value={label} maxLength={64} disabled={!!busy} onChange={(event) => setLabel(event.target.value)} /></label>
      {kind === 'http' ? <>
        <label className={styles.field}>MCP 地址（HTTPS 或 http://localhost）<input required value={url} maxLength={2048} placeholder="https://docs.example.com/mcp" disabled={!!busy} onChange={(event) => setUrl(event.target.value)} /></label>
        <label className={styles.field}>自定义请求头（每行 Name: Value，可不填）<textarea aria-label="自定义请求头" value={headersText} rows={2} maxLength={4096} spellCheck={false}
          style={{ display: 'block', width: '100%', fontFamily: 'monospace' }} disabled={!!busy} onChange={(event) => setHeadersText(event.target.value)} /></label>
        {headersParsed.skipped > 0 && <p className={styles.hint}>有 {headersParsed.skipped} 行无法识别（需「Name: Value」格式），将被忽略。</p>}
      </> : <>
        <label className={styles.field}>启动命令<input required value={command} maxLength={512} placeholder="npx" disabled={!!busy} onChange={(event) => setCommand(event.target.value)} /></label>
        <label className={styles.field}>参数（每行一个，可不填）<textarea aria-label="命令参数" value={argsText} rows={2} maxLength={4096} spellCheck={false}
          style={{ display: 'block', width: '100%', fontFamily: 'monospace' }} placeholder={'-y\n@playwright/mcp@latest'} disabled={!!busy} onChange={(event) => setArgsText(event.target.value)} /></label>
        <label className={styles.field}>环境变量（每行 NAME=VALUE，可不填，值不展开）<textarea aria-label="环境变量" value={envText} rows={2} maxLength={4096} spellCheck={false}
          style={{ display: 'block', width: '100%', fontFamily: 'monospace' }} disabled={!!busy} onChange={(event) => setEnvText(event.target.value)} /></label>
        {envParsed.skipped > 0 && <p className={styles.hint}>有 {envParsed.skipped} 行无法识别（需「NAME=VALUE」格式），将被忽略。</p>}
        <label className={styles.field}>工作目录（可不填）<input value={cwd} maxLength={1024} disabled={!!busy} onChange={(event) => setCwd(event.target.value)} /></label>
      </>}
      <Button type="submit" disabled={!connectors || !!busy || !draft}>添加连接器</Button>
    </form>
    {connectors?.map((connector) => <section key={connector.id} className={styles.fields} aria-label={connector.label}>
      <div className={styles.providerHeading}><div><h3>{connector.label}</h3><p>{connector.kind === 'stdio' ? '本地 stdio' : 'HTTP'} · {connectorSummary(connector)} · {connector.enabled ? '已启用配置' : '已停用配置'}</p></div></div>
      <div className={styles.urlRow}>
        <Button disabled={!!busy} onClick={() => void update({ kind: 'discover', id: connector.id })}>发现工具</Button>
        <Button disabled={!!busy} onClick={() => void update({ kind: 'enabled', id: connector.id, enabled: !connector.enabled })}>{connector.enabled ? '停用' : '启用'}</Button>
        {removing === connector.id ? <><Button disabled={!!busy} onClick={() => void update({ kind: 'remove', id: connector.id })}>确认移除</Button>
          <Button disabled={!!busy} onClick={() => setRemoving(undefined)}>取消</Button></>
          : <Button disabled={!!busy} onClick={() => setRemoving(connector.id)}>移除</Button>}
      </div>
      {!connector.tools.length && <p className={styles.hint}>没有已发现的工具。</p>}
      {connector.tools.map((tool) => <label key={tool.name} className={styles.field}>
        <span>{tool.name} · {annotations(tool)}{tool.description ? ` — ${tool.description}` : ''}</span>
        <input type="checkbox" aria-label={`允许 ${tool.name}`} checked={tool.allowed} disabled={!!busy}
          onChange={(event) => void update({ kind: 'allow', id: connector.id, name: tool.name, digest: tool.digest, enabled: event.target.checked })} />
      </label>)}
    </section>)}
    {busy === 'discover' && <p role="status">正在发现工具…</p>}
  </div>;
}
