import { useEffect, useRef, useState } from 'react';
import type { McpConnectorView, McpSettingsAction, McpToolView } from '@cloudhelm/contracts';
import { errorMessage } from './error-presentation.js';
import { Button, Icon } from './ui/index.js';
import { McpImportPanel } from './mcp-import-panel.js';
import { McpConnectorForm } from './mcp-connector-form.js';
import styles from './extension-settings.module.css';

export function mcpStatus(connector: McpConnectorView): string {
  if (connector.testFailed) return '测试失败';
  if (connector.availableForConversation) return `可用 · ${connector.tools.filter(({ allowed }) => allowed).length} 个工具`;
  if (!connector.testedAt && !connector.tools.length) return '未测试';
  if (!connector.tools.length) return '测试通过 · 无工具';
  if (!connector.tools.some(({ allowed }) => allowed)) return '待授权工具';
  return connector.enabled ? '不可用 · 检查凭据' : '已停用';
}

function annotations(tool: McpToolView): string {
  return [tool.readOnlyHint && '只读', tool.destructiveHint && '破坏性', tool.idempotentHint && '幂等',
    tool.openWorldHint && '开放世界'].filter(Boolean).join(' / ') || '无注解';
}

export function McpSettings(): React.JSX.Element {
  const [connectors, setConnectors] = useState<McpConnectorView[]>();
  const [query, setQuery] = useState('');
  const [expanded, expand] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [modal, setModal] = useState<'add' | 'import'>();
  const [busy, setBusy] = useState<McpSettingsAction['kind'] | 'routing'>();
  const [statusId, setStatusId] = useState<string>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [direct, setDirect] = useState<boolean>();
  const [routingError, setRoutingError] = useState('');
  const lock = useRef(false);
  useEffect(() => {
    let active = true;
    void window.cloudhelm.listMcpConnectors().then((result) => { if (active) { setConnectors(result); setError(''); } })
      .catch((cause) => { if (active) setError(errorMessage(cause)); });
    void window.cloudhelm.agentMcpSettings().then((value) => { if (active) { setDirect(value); setRoutingError(''); } })
      .catch((cause) => { if (active) setRoutingError(errorMessage(cause)); });
    return () => { active = false; };
  }, [reload]);

  async function update(action: Extract<McpSettingsAction, { id: string }>): Promise<void> {
    if (lock.current) return;
    lock.current = true; setBusy(action.kind); setStatusId(action.id); setError('');
    try {
      setConnectors(await window.cloudhelm.updateMcpSettings(action));
      if (action.kind === 'discover') expand(action.id);
      if (action.kind === 'remove') { setRemoving(undefined); expand(undefined); }
    } catch (cause) {
      setError(errorMessage(cause));
      try { setConnectors(await window.cloudhelm.listMcpConnectors()); } catch { /* keep last confirmed list */ }
    } finally { lock.current = false; setBusy(undefined); }
  }

  async function route(enabled: boolean): Promise<void> {
    if (lock.current || direct === enabled) return;
    lock.current = true; setBusy('routing'); setRoutingError('');
    try { await window.cloudhelm.saveAgentMcpSettings(enabled); setDirect(enabled); }
    catch (cause) { setRoutingError(errorMessage(cause)); }
    finally { lock.current = false; setBusy(undefined); }
  }

  const matched = connectors?.filter(({ label, kind }) => `${label} ${kind}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <div className={styles.panel} role="tabpanel" id="model-panel-mcp" aria-labelledby="model-tab-mcp">
    <div className={styles.content}>
      <header className={styles.heading}><div><h2>MCP 连接器</h2>
        <p>新对话默认加载可用的连接器，也可在输入框「+ → MCP」手动限定范围。</p></div></header>
      <div className={styles.setting}>
        <label htmlFor="mcp-direct"><strong>主代理直接使用 MCP</strong><small>关闭时通过子代理使用。主代理工具在会话建立时加载，已建立的会话不会实时切换。</small></label>
        <input id="mcp-direct" type="checkbox" role="switch" checked={direct ?? false} disabled={direct === undefined || !!busy}
          onChange={(event) => void route(event.target.checked)} />
      </div>
      {routingError && <p role="alert" className={styles.error}>{routingError}</p>}
      <div className={styles.toolbar}>
        <input type="search" aria-label="搜索 MCP 连接器" placeholder="搜索连接器…" value={query} onChange={(event) => setQuery(event.target.value)} />
        <Button disabled={!!busy} onClick={() => setReload((value) => value + 1)} title="刷新列表" aria-label="刷新列表"><Icon name="refresh" size={14} /></Button>
        <Button disabled={!connectors || !!busy} onClick={() => setModal('import')}>导入配置</Button>
        <Button disabled={!connectors || !!busy} variant="primary" onClick={() => setModal('add')}><Icon name="plus" size={14} />手动添加</Button>
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.list} aria-label="已配置的连接器">
        {matched?.map((connector) => <section key={connector.id} aria-label={connector.label}>
          <div className={styles.row}>
            <span className={styles.rowIcon}><Icon name={connector.kind === 'stdio' ? 'terminal' : 'server'} size={16} /></span>
            <span className={styles.identity}><strong>{connector.label}</strong>
              <small>{connector.kind === 'stdio' ? '本地 stdio' : 'Streamable HTTP'} · {connector.enabled ? '已启用' : '已停用'}</small></span>
            <span className={styles.badge} data-level={connector.testFailed ? 'error' : connector.availableForConversation ? 'ready' : undefined}>
              {busy === 'discover' && statusId === connector.id ? '正在测试…' : mcpStatus(connector)}</span>
            <div className={styles.actions}>
              <Button title="测试连接并列出工具" disabled={!!busy} onClick={() => void update({ kind: 'discover', id: connector.id })}>测试</Button>
              <Button aria-expanded={expanded === connector.id} onClick={() => expand(expanded === connector.id ? undefined : connector.id)}>详情</Button>
              <input type="checkbox" role="switch" checked={connector.enabled} disabled={!!busy} aria-label={`启用 ${connector.label}`}
                onChange={(event) => void update({ kind: 'enabled', id: connector.id, enabled: event.target.checked })} />
            </div>
          </div>
          {expanded === connector.id && <div className={styles.expansion}>
            <code>{connector.kind === 'http' ? connector.url : [connector.command, ...(connector.args ?? [])].join(' ')}</code>
            {connector.testedAt && <small className={styles.hint}>最近测试：{new Date(connector.testedAt).toLocaleString()} · {connector.testFailed ? '失败，工具暂不可用' : '连接成功'}</small>}
            {connector.tools.length === 0 ? <p className={styles.hint}>没有可审核的工具。点击「测试」获取工具列表。</p> :
              <div className={styles.previewList}>{connector.tools.map((tool) => <label key={tool.name}>
                <input type="checkbox" aria-label={`允许 ${tool.name}`} checked={tool.allowed} disabled={!!busy || connector.testFailed}
                  onChange={(event) => void update({ kind: 'allow', id: connector.id, name: tool.name, digest: tool.digest, enabled: event.target.checked })} />
                <span><strong>{tool.name}</strong><small>{annotations(tool)}{tool.description && ` · ${tool.description}`}</small></span>
              </label>)}</div>}
            <div className={styles.actions}>{removing === connector.id ? <>
              <Button disabled={!!busy} onClick={() => void update({ kind: 'remove', id: connector.id })}>确认移除</Button>
              <Button disabled={!!busy} onClick={() => setRemoving(undefined)}>取消</Button>
            </> : <Button disabled={!!busy} onClick={() => setRemoving(connector.id)}>移除连接器</Button>}</div>
          </div>}
        </section>)}
        {!matched?.length && <div className={styles.empty}>{!connectors ? (error ? '无法读取连接器' : '正在读取…')
          : connectors.length ? '没有匹配的连接器' : '尚未添加连接器。可导入现有配置，或手动添加。'}</div>}
      </div>
      <p className={styles.hint}>保存不启动进程。测试会启动本地命令或连接服务器，但不调用工具。仅在审核工具并启用连接器后，新会话才会加载。服务器注解不是安全证明。</p>
    </div>
    {modal === 'add' && <McpConnectorForm close={() => setModal(undefined)} save={async (draft) => {
      setConnectors(await window.cloudhelm.updateMcpSettings({ kind: 'add', draft }));
    }} />}
    {modal === 'import' && connectors && <McpImportPanel close={() => setModal(undefined)} connectors={connectors} changed={setConnectors} />}
  </div>;
}
