import { useCallback, useEffect, useRef, useState } from 'react';
import type { DebugDiagnosticEntry, DebugDiagnosticsAction, DebugDiagnosticsView } from '@cloudhelm/contracts';
import { useUi } from './store.js';
import { useTheme } from './theme-store.js';
import { Button, Icon, Pill, SegmentedControl } from './ui/index.js';
import { copyText } from './clipboard.js';
import { errorMessage } from './error-presentation.js';
import { DebugReplaySettings } from './debug-replay-settings.js';
import styles from './debug-settings.module.css';

const categories: Record<string, string> = { model: '模型', task: '任务', terminal: '终端', tool: '工具', mcp: 'MCP',
  sftp: 'SFTP', ssh: 'SSH', review: '审核', approval: '批准', authentication: '认证', operation: '操作', capture: '采集标记' };

export function DebugSettings({ report }: { report(error: string): void }): React.JSX.Element {
  const [panel, setPanel] = useState<'capture' | 'replay'>('capture');
  return <div className={styles.stack}>
    <header><h2>开发诊断</h2><p>开始采集 → 复现并添加标记 → 筛选或导出证据。诊断不会重新请求模型或执行远端操作。</p></header>
    <SegmentedControl<'capture' | 'replay'> ariaLabel="开发诊断分组" size="compact" value={panel} onValueChange={setPanel}
      options={[{ value: 'capture', label: '现场诊断' }, { value: 'replay', label: '详细回放' }]} />
    {panel === 'capture' ? <LiveDiagnostics report={report} /> : <DebugReplaySettings report={report} />}
  </div>;
}

function LiveDiagnostics({ report }: { report(error: string): void }): React.JSX.Element {
  const [view, setView] = useState<DebugDiagnosticsView>();
  const [version, setVersion] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [live, setLive] = useState(false);
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState('');
  const [category, setCategory] = useState('');
  const [expanded, setExpanded] = useState('');
  const pending = useRef<Promise<DebugDiagnosticsView> | undefined>(undefined);
  const layout = useUi((state) => state.layoutMode);
  const theme = useTheme((state) => state.resolved);
  const snapshot = useUi((state) => state.snapshot);
  const sessions = useUi((state) => Object.keys(state.terminals).length);
  const metrics = { connected: snapshot?.hosts.filter((host) => !host.archived && host.status === 'connected').length ?? 0,
    sessions, running: Object.values(snapshot?.execution ?? {}).filter(({ model }) => model === 'running').length,
    approvals: snapshot?.approvals.length ?? 0, inputs: snapshot?.inputs.length ?? 0,
    unknown: snapshot?.operations.filter(({ status, reconciledAt }) => status === 'unknown' && !reconciledAt).length ?? 0 };

  useEffect(() => {
    let active = true;
    void window.cloudhelm.appVersion().then((result) => { if (active) setVersion(result); }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  const refresh = useCallback(async (kind: DebugDiagnosticsAction, silent = false) => {
    const outstanding = pending.current;
    if (outstanding) {
      if (silent) return;
      await outstanding.catch(() => {});
      if (pending.current) return;
    }
    if (!silent) { setBusy(true); setFeedback(''); }
    const request = window.cloudhelm.debugDiagnostics(kind);
    pending.current = request;
    try { setView(await request); }
    catch (error) { setLive(false); report(errorMessage(error)); }
    finally { pending.current = undefined; if (!silent) setBusy(false); }
  }, [report]);

  useEffect(() => { void refresh('status', true); }, [refresh]);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh('status', true); }, 2000);
    return () => clearInterval(timer);
  }, [live, refresh]);

  const needle = query.trim().toLowerCase();
  const filtered = (view?.events ?? []).filter((entry) => (!level || entry.level === level)
    && (!category || entry.event.split('.', 1)[0] === category)
    && (!needle || fields(entry).some((value) => value?.toLowerCase().includes(needle))));
  const visible = [...filtered].reverse();
  const categoryOptions = [...new Set(view?.events.map((row) => row.event.split('.', 1)[0]!) ?? [])].sort();
  const diagnosticExport = () => JSON.stringify({ schema: 'cloudhelm.diagnostics.v1', exportedAt: new Date().toISOString(),
    version, layout, theme, metrics, ...view, filters: { category, level, queryApplied: !!query.trim() }, events: filtered }, null, 2);
  function download(): void {
    const url = URL.createObjectURL(new Blob([diagnosticExport()], { type: 'application/json' }));
    const anchor = document.createElement('a'); anchor.href = url;
    anchor.download = `cloudhelm-diagnostics-${new Date().toISOString().replaceAll(':', '-')}.json`;
    anchor.click(); window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    setFeedback('已请求下载当前诊断。');
  }
  return <>
    <div className={styles.metrics} aria-label="运行概况">{Object.entries({ 应用版本: version || '—', 已连接主机: metrics.connected,
      终端会话: metrics.sessions, 运行中模型: metrics.running, 待审批与交互: metrics.approvals + metrics.inputs, 待核验未知操作: metrics.unknown })
      .map(([label, value]) => <span key={label}><small>{label}</small><strong>{value}</strong></span>)}</div>
    <section className={styles.card} aria-label="采集设置">
      <div className={styles.cardHead}><h3><Icon name="shield" size={15} />诊断采集</h3>
        {view && <Pill>{view.recording ? '正在采集' : '未采集'} · {view.safety === 'enforced' ? '审核已启用' : '启动环境免审'}</Pill>}</div>
      <p>只保留事件、时间、状态码与关联 ID，不记录聊天、命令、地址、路径或凭据。关闭应用后内存采集自动清空。</p>
      <label className={styles.toggle}><span>安全与交互事件<small>将审批、认证、输入和工具拒绝纳入诊断。不改变安全规则。</small></span>
        <input type="checkbox" role="switch" checked={view?.traceSecurity ?? false} disabled={!view || busy}
          onChange={(event) => void refresh(event.target.checked ? 'security-on' : 'security-off')} /></label>
      <div className={styles.actions}>
        <Button variant="primary" disabled={!view || busy} onClick={() => {
          if (!view?.events.length || window.confirm('开始新采集将清空当前内存事件。继续？')) void refresh('capture');
        }}>开始新采集</Button>
        <Button disabled={!view || busy} onClick={() => void refresh(view?.recording ? 'stop' : 'start')}>{view?.recording ? '暂停采集' : '继续采集'}</Button>
        <Button disabled={!view?.recording || busy} onClick={() => void refresh('mark')}>添加复现标记</Button>
        <label>内存容量 <select disabled={!view || busy} value={view?.capacity ?? 200}
          onChange={(event) => void refresh(`buffer-${event.target.value}` as DebugDiagnosticsAction)}>
          {[200, 500, 1000].map((value) => <option key={value} value={value}>{value} 条</option>)}</select></label>
      </div>
      {view?.captureStartedAt && <p>采集起点：{new Date(view.captureStartedAt).toLocaleString()}</p>}
    </section>
    <section className={styles.card} aria-label="诊断事件时间线">
      <div className={styles.cardHead}><h3><Icon name="history" size={15} />事件时间线 · {visible.length} / {view?.events.length ?? 0}</h3>
        <label className={styles.auto}><input type="checkbox" checked={live} onChange={(event) => setLive(event.target.checked)} />自动刷新</label></div>
      <div className={styles.filters}>
        <input type="search" aria-label="按事件或关联 ID 搜索" placeholder="搜索事件、状态或关联 ID…" value={query} onChange={(event) => setQuery(event.target.value)} />
        <select aria-label="事件类别" value={category} onChange={(event) => setCategory(event.target.value)}><option value="">所有类别</option>
          {category && !categoryOptions.includes(category) && <option value={category}>{categories[category] ?? category}</option>}
          {categoryOptions.map((value) => <option key={value} value={value}>{categories[value] ?? value}</option>)}</select>
        <select aria-label="事件级别" value={level} onChange={(event) => setLevel(event.target.value)}><option value="">所有级别</option>
          <option value="error">错误</option><option value="info">信息</option><option value="debug">调试</option></select>
      </div>
      <div className={styles.events}>
        {visible.length ? visible.map((entry, index) => {
          const key = `${entry.time}-${filtered.length - index}-${entry.event}`;
          return <div className={styles.event} key={key}>
            <button type="button" aria-expanded={expanded === key} onClick={() => setExpanded(expanded === key ? '' : key)}>
              <time dateTime={entry.time}>{new Date(entry.time).toLocaleTimeString()}</time>
              <code title={entry.event}>{entry.event}</code>
              <small data-error={entry.level === 'error'}>{entry.level}{entry.durationMs !== undefined && ` · ${entry.durationMs} ms`}</small>
            </button>
            {expanded === key && <pre>{JSON.stringify(entry, null, 2)}</pre>}
          </div>;
        }) : <p>没有匹配事件。开始采集后复现问题，并刷新时间线。</p>}
      </div>
      <div className={styles.actions}>
        <Button disabled={busy} onClick={() => void refresh('status')}>刷新</Button>
        <Button disabled={!view || busy} onClick={async () => setFeedback(await copyText(diagnosticExport())
          ? '已复制当前筛选结果与运行概况。' : '无法写入剪贴板。')}>复制摘要</Button>
        <Button disabled={!view || busy} onClick={download}><Icon name="download" size={13} />导出 JSON</Button>
        <Button disabled={!view?.events.length || busy} onClick={() => void refresh('clear')}>清空事件</Button>
      </div>
      {feedback && <p role="status">{feedback}</p>}
    </section>
  </>;
}

function fields(entry: DebugDiagnosticEntry): (string | undefined)[] {
  return [entry.event, entry.taskId, entry.hostId, entry.operationId, entry.requestId, entry.errorCode, entry.status];
}
