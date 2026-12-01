import { useEffect, useMemo, useState } from 'react';
import type { DebugReplayAction, DebugReplayView } from '@cloudhelm/contracts';
import { Button, Icon } from './ui/index.js';
import { copyText } from './clipboard.js';
import styles from './debug-settings.module.css';

export function DebugReplaySettings({ report }: { report(error: string): void }): React.JSX.Element {
  const [view, setView] = useState<DebugReplayView>();
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState('');
  const [text, setText] = useState<string>();
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let active = true;
    void window.cloudhelm.debugReplay('status').then((value) => { if (active) setView(value); },
      (error: unknown) => { if (active) report(String(error)); });
    return () => { active = false; };
  }, [report]);
  const act = async (action: DebugReplayAction) => {
    setBusy(true);
    try {
      const next = await window.cloudhelm.debugReplay(action);
      setView(next);
      if (action === 'read') setText(next.text ?? '');
      if (action === 'clear') setText(undefined);
    }
    catch (error) { report(String(error)); }
    finally { setBusy(false); }
  };
  const query = filter.trim();
  const shown = useMemo(() => (!kind && !query) || !text ? text : text.split('\n').filter((line) => {
    try {
      const row = JSON.parse(line);
      return (!kind || row?.type === kind) && (!query || [row?.taskId, row?.operationId, row?.toolCallId, row?.requestId, row?.captureId, row?.roundId].includes(query));
    } catch { return false; }
  }).join('\n'), [text, kind, query]);
  return <section className={styles.card} aria-label="调试与离线回放">
    <h3><Icon name="history" size={15} />本地详细回放</h3>
    <p>默认关闭，重启后不会自动开启。开启后，可见聊天正文和操作记录会写入本地文件，不上传。请不要在聊天中粘贴秘密。</p>
    {view && <><p>文件：<code>{view.file}</code></p>
      <p role="status">{view.enabled ? '正在记录' : '未在记录'}{view.error && ` · ${view.error}`}</p>
      <label className={styles.toggle}><span>启用详细回放</span><input type="checkbox" role="switch" aria-label="启用详细回放"
        checked={view.enabled} disabled={busy} onChange={(event) => void act(event.target.checked ? 'enable' : 'disable')} /></label>
      <div className={styles.actions}><Button disabled={busy} onClick={() => void act('read')}>读取本地回放</Button>
        <Button disabled={busy} onClick={() => {
          if (window.confirm('停止记录并删除本地详细日志？此操作不会删除会话历史。')) void act('clear');
        }}>清除详细日志</Button></div></>}
    {text !== undefined && <div className={styles.replay}>
      <p>只读事件流；不重新请求模型或执行命令。记录可能不完整。</p>
      <div className={styles.actions}><label>记录类型 <select value={kind} onChange={(event) => setKind(event.target.value)}>
        <option value="">全部</option><option value="message">对话</option><option value="diagnostic">运行诊断</option>
        <option value="operation-record">操作</option><option value="terminal-command-record">终端记录</option>
        <option value="model-payload">模型请求载荷</option><option value="capture-start">采集起点</option>
      </select></label><label>会话、操作、请求或采集 ID <input value={filter} onChange={(event) => setFilter(event.target.value)} /></label></div>
      <textarea aria-label="本地回放记录" readOnly rows={12} value={shown ?? ''} />
      <div className={styles.actions}><Button disabled={!shown?.trim() || busy} onClick={async () => {
        if (window.confirm('详细回放可能包含本地项目或对话信息。确认复制筛选结果？')) {
          setNotice(await copyText(shown ?? '') ? '已复制筛选后的回放。分享前请检查内容。' : '无法写入剪贴板。');
        }
      }}>复制筛选后的 JSONL</Button></div>
      {notice && <p role="status">{notice}</p>}
      {!shown?.trim() && <p>没有匹配的记录。</p>}
    </div>}
  </section>;
}
