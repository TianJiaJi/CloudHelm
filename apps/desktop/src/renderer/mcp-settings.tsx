import { useEffect, useRef, useState } from 'react';
import type { McpConnectorView, McpSettingsAction } from '@cloudhelm/contracts';
import { errorMessage } from './error-presentation.js';
import { Button } from './ui/index.js';
import { McpImportPanel } from './mcp-import-panel.js';
import styles from './model-settings.module.css';

export function McpSettings(): React.JSX.Element {
  const [connectors, setConnectors] = useState<McpConnectorView[]>();
  const [label, setLabel] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [busy, setBusy] = useState<McpSettingsAction['kind']>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [removing, setRemoving] = useState<string>();
  const lock = useRef(false);
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    let active = true;
    void window.cloudhelm.listMcpConnectors().then((value) => { if (active) { setConnectors(value); setError(''); } })
      .catch((cause: unknown) => { if (active) setError(errorMessage(cause)); });
    return () => { active = false; };
  }, [reload]);
  async function update(action: McpSettingsAction): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy(action.kind); setError('');
    try {
      setConnectors(await window.cloudhelm.updateMcpSettings(action));
      if (action.kind === 'add') { setLabel(''); setEndpoint(''); }
      if (action.kind === 'remove') setRemoving(undefined);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(undefined); }
  }
  return <div className={styles.detail} role="tabpanel" id="model-panel-mcp" aria-labelledby="model-tab-mcp" aria-busy={!!busy}>
    <div className={styles.providerHeading}><div><h2>MCP</h2><p>添加公网 HTTPS 连接器并审核工具。保存地址不联网；只有点击「发现工具」才请求该地址。</p></div>
      <Button onClick={() => setImporting((value) => !value)} aria-expanded={importing}>从配置添加</Button></div>
    {importing && <McpImportPanel close={() => setImporting(false)} useDraft={(item) => {
      setLabel(item.label); setEndpoint(item.endpoint); setImporting(false);
    }} />}
    <p className={styles.hint}>目前仅支持不需要凭据的服务。聊天调用尚未开放；工具的“只读”标记由服务器声明，不是安全证明。</p>
    {error && <p role="alert">{error} {!connectors && <Button onClick={() => setReload((value) => value + 1)}>重新读取</Button>}</p>}
    {!connectors && !error && <p role="status">正在读取连接器…</p>}
    <form className={styles.fields} onSubmit={(event) => { event.preventDefault(); void update({ kind: 'add', draft: { label, endpoint } }); }}>
      <label className={styles.field}>连接器名称<input required value={label} maxLength={64} disabled={!!busy} onChange={(event) => setLabel(event.target.value)} /></label>
      <label className={styles.field}>MCP HTTPS 地址<input required value={endpoint} type="url" maxLength={2048} placeholder="https://docs.example.com/mcp" disabled={!!busy} onChange={(event) => setEndpoint(event.target.value)} /></label>
      <Button type="submit" disabled={!connectors || !!busy || !label.trim() || !endpoint.trim()}>添加连接器</Button>
    </form>
    {connectors?.map((connector) => <section key={connector.id} className={styles.fields} aria-label={connector.label}>
      <div className={styles.providerHeading}><div><h3>{connector.label}</h3><p>{connector.endpoint} · {connector.enabled ? '已启用配置' : '已停用配置'}</p></div></div>
      <div className={styles.urlRow}>
        <Button disabled={!!busy} onClick={() => void update({ kind: 'discover', id: connector.id })}>发现工具</Button>
        <Button disabled={!!busy} onClick={() => void update({ kind: 'enabled', id: connector.id, enabled: !connector.enabled })}>{connector.enabled ? '停用' : '启用'}</Button>
        {removing === connector.id ? <><Button disabled={!!busy} onClick={() => void update({ kind: 'remove', id: connector.id })}>确认移除</Button>
          <Button disabled={!!busy} onClick={() => setRemoving(undefined)}>取消</Button></>
          : <Button disabled={!!busy} onClick={() => setRemoving(connector.id)}>移除</Button>}
      </div>
      {!connector.tools.length && <p className={styles.hint}>没有已发现的工具。</p>}
      {connector.tools.map((tool) => <label key={tool.name} className={styles.field}>
        <span>{tool.name} · {tool.readOnlyHint ? '声明只读' : '未声明只读'}{tool.description ? ` — ${tool.description}` : ''}</span>
        <input type="checkbox" aria-label={`允许 ${tool.name}`} checked={tool.allowed} disabled={!!busy || !tool.readOnlyHint}
          onChange={(event) => void update({ kind: 'allow', id: connector.id, name: tool.name, digest: tool.digest, enabled: event.target.checked })} />
      </label>)}
    </section>)}
    {busy === 'discover' && <p role="status">正在发现工具…</p>}
  </div>;
}
