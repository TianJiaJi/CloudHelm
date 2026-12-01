import type { SubagentActionEvent, SubagentAgentRecord } from '@cloudhelm/contracts';
import { SubagentAgentCard } from './subagent-agent-card.js';
import styles from './subagent-monitor.module.css';

/** Temporary side window watching live subagent runs: mirrored action trails,
 * pending questions and receipts of the ledger records that are still live.
 * Records are projections only; the backend ledger stays authoritative. */
export function SubagentMonitor({ records, actions, report }: {
  records: SubagentAgentRecord[]; actions: Record<string, SubagentActionEvent[]>; report(error: string): void;
}): React.JSX.Element {
  const live = [...records].sort((left, right) => left.createdAt - right.createdAt);
  return <section className={styles.monitor} aria-label="子代理运行情况">
    {!live.length && <p className={styles.empty}>当前没有运行中的子代理。子代理启动后会在这里临时显示进展；已结束的记录保留在对话中的子代理卡片里。</p>}
    {live.map((record) => <SubagentAgentCard key={record.agentId} record={record} actions={actions[record.agentId] ?? []}
      report={report} defaultOpen />)}
  </section>;
}
