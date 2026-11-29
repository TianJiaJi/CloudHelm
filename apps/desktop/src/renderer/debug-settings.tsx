import { useEffect, useState } from 'react';
import type { DebugDiagnosticsAction, DebugDiagnosticsView } from '@cloudhelm/contracts';
import { useUi } from './store.js';
import { useTheme } from './theme-store.js';
import { Button, Icon, Pill } from './ui/index.js';
import { copyText } from './clipboard.js';
import { DebugReplaySettings } from './debug-replay-settings.js';
import styles from './debug-settings.module.css';

export function DebugSettings({ report }: { report(error: string): void }): React.JSX.Element {
  const [view, setView] = useState<DebugDiagnosticsView>();
  const [version, setVersion] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const layout = useUi((state) => state.layoutMode);
  const theme = useTheme((state) => state.resolved);
  const sessions = useUi((state) => Object.keys(state.terminals).length);
  const connected = useUi((state) => state.snapshot?.hosts.filter((host) => !host.archived && host.status === 'connected').length ?? 0);
  useEffect(() => {
    let active = true;
    void window.cloudhelm.debugDiagnostics('status').then((value) => { if (active) setView(value); }, (error: unknown) => { if (active) report(String(error)); });
    void window.cloudhelm.appVersion().then((value) => { if (active) setVersion(value); }, () => undefined);
    return () => { active = false; };
  }, [report]);

  async function action(kind: DebugDiagnosticsAction, copy = false): Promise<void> {
    setBusy(true); setStatus('');
    try {
      const next = await window.cloudhelm.debugDiagnostics(kind);
      setView(next);
      if (copy) {
        const data = JSON.stringify({ version, layout, theme, ssh: { connected, sessions }, ...next }, null, 2);
        setStatus(await copyText(data) ? '已复制诊断摘要。' : '无法写入剪贴板。');
      }
    } catch (error) { report(String(error)); }
    finally { setBusy(false); }
  }

  const visible = (view?.events ?? []).filter((entry) => !errorsOnly || entry.level === 'error').slice().reverse();
  return <div className={styles.stack}>
    <header><h2>调试</h2><p>查看连接、运行状态和本地诊断。不会执行或重放远端操作。</p></header>
    <div className={styles.metrics} aria-label="运行概况"><span><small>已连接主机</small><strong>{connected}</strong></span>
      <span><small>终端会话</small><strong>{sessions}</strong></span><span><small>版本</small><strong>{version || '—'}</strong></span></div>
    <section className={styles.card} aria-labelledby="debug-security-heading">
      <div className={styles.cardHead}><h3 id="debug-security-heading"><Icon name="shield" size={15} />安全与诊断</h3>
        {view && <Pill>{view.safety === 'enforced' ? '安全审核已启用' : '启动环境已启用免审'}</Pill>}</div>
      <p>这里的开关只控制诊断记录，不改变 SSH 指纹校验、凭据隔离或 Agent 审核规则。</p>
      <label className={styles.toggle}><span>记录运行诊断<small>仅在内存中保留最近 200 条事件，不包含命令、聊天、地址或凭据。</small></span>
        <input type="checkbox" role="switch" aria-label="记录运行诊断" checked={view?.recording ?? false} disabled={!view || busy}
          onChange={(event) => void action(event.target.checked ? 'start' : 'stop')} /></label>
      <label className={styles.toggle}><span>记录安全诊断<small>在运行诊断中纳入审核、认证和拒绝事件的类型及耗时。</small></span>
        <input type="checkbox" role="switch" aria-label="记录安全诊断" checked={view?.traceSecurity ?? false} disabled={!view || busy}
          onChange={(event) => void action(event.target.checked ? 'security-on' : 'security-off')} /></label>
      <div className={styles.actions}>
        <Button disabled={!view || busy} onClick={() => void action('status')}>刷新</Button>
        <Button disabled={!view || busy} onClick={() => void action('status', true)}><Icon name="copy" size={13} />复制诊断摘要</Button>
        <Button disabled={busy || !view?.events.length} onClick={() => void action('clear')}>清空事件</Button>
        <label><input type="checkbox" checked={errorsOnly} onChange={(event) => setErrorsOnly(event.target.checked)} />仅错误</label>
      </div>
      {status && <p role="status">{status}</p>}
      <div className={styles.events} aria-label="最近诊断事件">
        {visible.length ? visible.map((entry, index) => <div key={`${entry.time}-${index}`}>
          <time dateTime={entry.time}>{new Date(entry.time).toLocaleTimeString()}</time><code>{entry.event}</code><small>{entry.durationMs === undefined ? entry.level : `${entry.level} · ${entry.durationMs} ms`}</small>
        </div>) : <p>当前没有匹配的事件。开始记录后，可复现问题并刷新。</p>}
      </div>
    </section>
    <DebugReplaySettings report={report} />
  </div>;
}
