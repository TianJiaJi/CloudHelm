import { useEffect, useState } from 'react';
import type { SubagentActionEvent, SubagentAgentRecord, SubagentAgentStatus, SubagentArtifactPushResult, SubagentReceipt } from '@cloudhelm/contracts';
import { useUi } from './store.js';
import { capture, Icon, type IconName } from './ui-helpers.js';
import { subagentRecordIsLive } from './subagent-live.js';
import panelStyles from './agent-panel.module.css';
import styles from './subagent-agent-card.module.css';

/** Mirrored subagent agents and actions are projections only: the ledger
 * decides liveness, the kill gate and pending questions; this card never
 * invents state. */
export { subagentRecordIsLive };
const STATUS_LABEL: Record<SubagentAgentStatus, string> = {
  running: '运行中', needs_input: '等待回答', idle: '空闲待收',
  done: '已完成', failed: '失败', recycled: '已回收', killed: '已终止', interrupted: '已中断'
};
const KIND_LABEL = { prepare: '准备', research: '调研' } as const;
const ACTION_ICON: Record<SubagentActionEvent['kind'], IconName> = { command: 'terminal', 'file-write': 'file', push: 'arrow', request: 'chat' };
const TERMINAL_NOTE = '会话记录已保留，可在会话存档中回放。';

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function pushLabel(push: SubagentArtifactPushResult | undefined): string {
  if (!push) return '未推送';
  if (push.status === 'uploaded') return `已推送：${push.remotePath}`;
  if (push.status === 'exists') return '目标已存在';
  if (push.status === 'denied') return '推送被拒';
  return '推送失败';
}

/** True while the ledger still counts the agent as live: live cards stay
 * pinned at the conversation tail instead of a historical turn. */

/** Tail projection below the transcript turns. Records are pre-filtered by
 * the transcript (live agents plus settled records without a matching turn),
 * oldest first. */
export function SubagentAgentCards({ records, actions, report }: {
  records: SubagentAgentRecord[]; actions: Record<string, SubagentActionEvent[]>; report(error: string): void;
}): React.JSX.Element | null {
  if (!records.length) return null;
  return <>{[...records].sort((left, right) => left.createdAt - right.createdAt).map((record) =>
    <SubagentAgentCard key={record.agentId} record={record} actions={actions[record.agentId] ?? []} report={report} />)}</>;
}

export function SubagentAgentCard({ record, actions, report, defaultOpen }: {
  record: SubagentAgentRecord; actions: SubagentActionEvent[]; report(error: string): void; defaultOpen?: boolean;
}): React.JSX.Element {
  const live = subagentRecordIsLive(record);
  const [userOpen, setUserOpen] = useState<boolean | undefined>(undefined);
  const open = userOpen ?? (defaultOpen || record.status === 'needs_input');
  const [now, setNow] = useState(() => Date.now());
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [answerBusy, setAnswerBusy] = useState(false);
  const [draft, setDraft] = useState('');
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  const elapsed = formatDuration((live ? now : record.finishedAt ?? now) - record.createdAt);
  async function kill(): Promise<void> {
    if (stopping) return;
    setStopping(true);
    try { await capture(() => window.cloudhelm.stopSubagent(record.taskId, record.agentId), report); setConfirming(false); }
    finally { setStopping(false); }
  }
  async function answer(value: string): Promise<void> {
    if (answerBusy || !value.trim()) return;
    setAnswerBusy(true);
    try { await capture(() => window.cloudhelm.answerSubagent(record.taskId, record.agentId, value), report); }
    finally { setAnswerBusy(false); }
  }
  return <details className={panelStyles.turnProcess} data-subagent-state={live ? 'live' : 'ended'} open={open}
    onToggle={(event) => setUserOpen(event.currentTarget.open)}>
    <summary>
      <Icon name="chevron" size={11} />
      <span title={record.briefing}>{KIND_LABEL[record.kind]}子代理</span>
      <small>{STATUS_LABEL[record.status]}</small>
      <span className={styles.elapsed}>{elapsed}</span>
      {live && <button type="button" className={styles.sideOpen} title="在侧栏查看" aria-label="在侧栏查看"
        onClick={(event) => { event.stopPropagation(); useUi.getState().openAuxSubagents(); }}><Icon name="expand" size={11} /></button>}
      {live && (confirming
        ? <span className={styles.killConfirm} role="alertdialog" aria-label="确认终止子代理"
            onClick={(event) => event.stopPropagation()}>
            <span>确认终止？</span>
            <button type="button" disabled={stopping} onClick={() => void kill()}>确认</button>
            <button type="button" disabled={stopping} onClick={() => setConfirming(false)}>取消</button>
          </span>
        : <button type="button" className={styles.kill} onClick={(event) => { event.stopPropagation(); setConfirming(true); }}>
            <Icon name="stop" size={11} />终止
          </button>)}
    </summary>
    <div className={panelStyles.turnProcessBody}>
      {record.status === 'needs_input' && record.pendingQuestion
        && <PendingQuestion question={record.pendingQuestion.question} options={record.pendingQuestion.options}
          draft={draft} setDraft={setDraft} busy={answerBusy} answer={answer} /> }
      {record.receipt && <ReceiptView receipt={record.receipt} />}
      {record.status === 'failed' && record.error && <p className={styles.error}>{record.error}</p>}
      <ActionTrail actions={actions} />
      {!live && <p className={styles.terminalNote}>{TERMINAL_NOTE}</p>}
    </div>
  </details>;
}

function PendingQuestion({ question, options, draft, setDraft, busy, answer }: {
  question: string; options?: string[]; draft: string; setDraft(value: string): void;
  busy: boolean; answer(value: string): void;
}): React.JSX.Element {
  return <div className={styles.question}>
    <p className={styles.questionText}>{question}</p>
    {!!options?.length && <div className={styles.options} role="group" aria-label="可选回答">
      {options.map((option) => <button key={option} type="button" disabled={busy} onClick={() => void answer(option)}>{option}</button>)}
    </div>}
    <form className={styles.answerForm} onSubmit={(event) => { event.preventDefault(); void answer(draft); }}>
      <input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="输入你的回答…" aria-label="自定义回答" disabled={busy} />
      <button type="submit" disabled={busy || !draft.trim()}>回答</button>
    </form>
  </div>;
}

function ReceiptView({ receipt }: { receipt: SubagentReceipt }): React.JSX.Element {
  if (receipt.kind === 'prepare') return <div className={styles.receipt}>
    <h4>交付清单</h4>
    <ul className={styles.artifacts}>{receipt.artifacts.map((artifact) => <li key={artifact.path}>
      <span className={styles.artifactPath}>{artifact.path}</span>
      <span className={styles.push} data-status={artifact.push?.status}>{pushLabel(artifact.push)}</span>
      <span>{formatBytes(artifact.bytes)} · {artifact.sha256.slice(0, 12)}</span>
    </li>)}</ul>
    <h4>验证</h4>
    {!!receipt.verification.checks.length && <ul className={styles.plainList}>{receipt.verification.checks.map((check) => <li key={check}>{check}</li>)}</ul>}
    <p className={styles.receiptText}>{receipt.verification.results}</p>
    {!!receipt.modifications.length && <><h4>变更</h4>
      <ul className={styles.plainList}>{receipt.modifications.map((change) => <li key={change}>{change}</li>)}</ul></>}
  </div>;
  return <div className={styles.receipt}>
    <h4>调研收据</h4>
    <details className={styles.conclusion}>
      <summary>结论</summary>
      <p className={styles.receiptText}>{receipt.conclusion}</p>
    </details>
    {!!receipt.evidence.length && <><h4>依据</h4>
      <ul className={styles.plainList}>{receipt.evidence.map((item) => <li key={item}>{item}</li>)}</ul></>}
    {!!receipt.alternatives.length && <><h4>备选方案</h4>
      <ul className={styles.plainList}>{receipt.alternatives.map((item) => <li key={item}>{item}</li>)}</ul></>}
    <h4>效度</h4>
    <p className={styles.receiptText}>{receipt.validity}</p>
  </div>;
}

function ActionTrail({ actions }: { actions: SubagentActionEvent[] }): React.JSX.Element | null {
  if (!actions.length) return null;
  return <ul className={styles.trail}>{actions.map((action, index) => <li
    key={`${action.createdAt}-${index}`} data-error={action.isError ? 'true' : undefined}>
    <Icon name={ACTION_ICON[action.kind]} size={11} />
    <span>{action.text}</span>
    {typeof action.durationMs === 'number' && <small>{formatDuration(action.durationMs)}</small>}
  </li>)}</ul>;
}
