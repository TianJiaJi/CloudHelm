import { useState } from 'react';
import type { SubagentView } from '@cloudhelm/contracts';
import { capture, Icon } from './ui-helpers.js';
import styles from './agent-panel.module.css';

const label: Record<SubagentView['status'], string> = {
  running: '正在分析', completed: '已完成', failed: '未完成', stopped: '已停止', interrupted: '已中断'
};
export function SubagentCard({ value, report }: { value: SubagentView; report(error: string): void }): React.JSX.Element {
  const [stopping, setStopping] = useState(false);
  return <details className={styles.turnProcess} aria-label={`子代理：${value.title}`}>
    <summary><Icon name="sparkles" size={13} /><span>子代理 · {value.title}</span><small>{label[value.status]}</small></summary>
    <div className={styles.turnProcessBody}>
      <p>仅分析，不使用工具或操作主机；结论不构成执行证据。</p>
      {value.finishedAt !== undefined && <small>用时 {Math.max(0, Math.round((value.finishedAt - value.startedAt) / 1000))} 秒</small>}
      {value.result && <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{value.result}</p>}
      {value.status === 'running' && <button type="button" disabled={stopping} onClick={() => {
        setStopping(true);
        void capture(() => window.cloudhelm.stopSubagent(value.taskId, value.id), report).finally(() => setStopping(false));
      }}>停止此子代理</button>}
    </div>
  </details>;
}
