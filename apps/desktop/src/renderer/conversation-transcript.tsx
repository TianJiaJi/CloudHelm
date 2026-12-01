import { memo, useState } from 'react';
import type { AppSnapshot, ReasoningProgress, SubagentActionEvent, SubagentAgentRecord, TaskView, TextProgress } from '@cloudhelm/contracts';
import { conversationTimeline, type TimelineEntry } from './conversation-timeline.js';
import { conversationTurns, type ConversationTurn } from './conversation-turns.js';
import { SubagentAgentCard, SubagentAgentCards, subagentRecordIsLive } from './subagent-agent-card.js';
import { assignSubagentRecordsToTurns } from './subagent-turn-assignment.js';
import { AgentPlan, AssistantIdentity, OperationActivity } from './agent-panel-parts.js';
import { ClarificationCard } from './clarification-card.js';
import { ReasoningContent } from './reasoning-content.js';
import { MarkdownMessage } from './markdown-message.js';
import { UserMessage } from './user-message.js';
import { copyEntries, copyText } from './clipboard.js';
import { openContextMenu } from './context-menu.js';
import { Icon } from './ui-helpers.js';
import { useUi } from './store.js';
import { presentTurn } from './conversation-presentation.js';
import styles from './agent-panel.module.css';

const AssistantReply = memo(function AssistantReply({ text, streaming, interrupted, report }: {
  text: string; streaming: boolean; interrupted: boolean; report(error: string): void;
}): React.JSX.Element {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  return <article className={styles.reply} aria-label="助手消息" data-streaming={streaming || undefined}
    onContextMenu={(event) => openContextMenu(event, copyEntries('复制文本', text, report), '消息操作')}>
    <MarkdownMessage text={text} streaming={streaming} />
    {interrupted && <p className={styles.replyInterrupted} role="status">回复未完成 · 已保留收到的内容</p>}
    {!streaming && <><footer className={styles.assistantActions}>
      <button type="button" aria-label="复制回答" title={copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败，点击重试' : '复制回答'}
        onClick={async () => setCopyState(await copyText(text) ? 'copied' : 'failed')} onBlur={() => setCopyState('idle')}>
        <Icon name={copyState === 'copied' ? 'check' : 'copy'} size={14} />复制回答</button>
    </footer><span className={styles.assistantCopyStatus} role="status">{copyState === 'copied' ? '回答已复制到剪贴板，不会执行。' : copyState === 'failed' ? '无法访问剪贴板，请重试或手动选择回答。' : ''}</span></>}
  </article>;
});

function Entry({ entry, conversation, report }: {
  entry: TimelineEntry; conversation: TaskView; report(error: string): void;
}): React.JSX.Element | null {
  if (entry.kind === 'clarification') return entry.value.status === 'pending' ? null : <ClarificationCard request={entry.value} />;
  if (entry.kind === 'operation') return <OperationActivity operation={entry.value} report={report} />;
  const message = entry.value;
  if (message.role === 'user') return <UserMessage message={message} canEdit={!!conversation.session && conversation.hostIds.length <= 1} report={report} />;
  if (message.role === 'agent') {
    if (!message.text.trim() && !message.reasoning?.text.trim()) return null;
    return <div className={styles.processMessage}>
      {!!message.reasoning?.text.trim() && <ReasoningContent value={message.reasoning} />}
      {!!message.text.trim() && <MarkdownMessage text={message.text} />}
    </div>;
  }
  return <aside className={styles.systemNotice}><Icon name="chat" size={13} /><div><strong>系统通知</strong><p>{message.text}</p></div></aside>;
}

function Turn({ turn, conversation, report, activity, approvalOperations, liveText, reasoning, agents, agentActions }: {
  turn: ConversationTurn; conversation: TaskView; report(error: string): void; activity?: string;
  approvalOperations: ReadonlySet<string>; liveText?: TextProgress; reasoning?: ReasoningProgress;
  agents?: SubagentAgentRecord[]; agentActions: Record<string, SubagentActionEvent[]>;
}): React.JSX.Element {
  const [expanded, setExpanded] = useState<boolean>();
  const { answer, process, following, processNeedsAttention, responseId, streaming, interrupted, text } = presentTurn(turn, approvalOperations, liveText);
  const processExpanded = expanded ?? processNeedsAttention;
  const plan = turn.latest && conversation.plan?.length ? conversation.plan : undefined;
  const responseReasoning = reasoning?.reasoning ?? answer?.value.reasoning;
  const hasProcess = process.length > 0 || !!responseReasoning?.text.trim() || !!plan;
  const finishedLabel = turn.operationCount ? '执行过程' : '处理过程';
  const clarification = turn.latest ? turn.entries.filter((entry) => entry.kind === 'clarification').at(-1)?.value : undefined;
  const receipt = clarification?.status === 'answered' ? '已收到补充信息' : clarification?.status === 'cancelled' ? '已停止本轮澄清'
    : clarification?.status === 'expired' ? '澄清已失效，请发送新消息继续' : undefined;
  return <section className={styles.turn} data-turn={turn.key}>
    {turn.input && <Entry entry={turn.input} conversation={conversation} report={report} />}
    {turn.supplements.map((entry) => <Entry key={entry.key} entry={entry} conversation={conversation} report={report} />)}
    {(text || hasProcess || activity || following.length > 0 || !!agents?.length) && <div className={styles.turnContent}>
      <AssistantIdentity />
      {hasProcess ? <details className={styles.turnProcess} open={processExpanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary><Icon name="chevron" size={13} /><span>{activity ?? finishedLabel}</span>
          {turn.operationCount > 0 && <small>{turn.operationCount} 次操作</small>}
          {turn.riskCount > 0 && <small>含风险接管记录</small>}
          {processNeedsAttention && <small>含待关注记录</small>}
        </summary>
        {processExpanded && <div className={styles.turnProcessBody}>
          {plan && <AgentPlan steps={plan} operations={turn.entries.flatMap((entry) => entry.kind === 'operation' ? [entry.value] : [])} />}
          {process.map((entry) => <Entry key={entry.key} entry={entry} conversation={conversation} report={report} />)}
          {!!responseReasoning?.text.trim() && <ReasoningContent value={responseReasoning} startedAt={reasoning?.createdAt} />}
          {turn.operationCount > 0 && <button type="button" onClick={() => useUi.getState().openReport(conversation.id)}>查看全部操作与证据</button>}
        </div>}
      </details> : activity ? <div className={styles.liveStatus} role="status"><span className={styles.activityPulse} aria-hidden="true" />{activity}</div> : null}
      {receipt && <p className={styles.interactionReceipt} role="status">{receipt}</p>}
      {!!agents?.length && agents.map((record) => <SubagentAgentCard key={record.agentId} record={record}
        actions={agentActions[record.agentId] ?? []} report={report} />)}
      {!!text && <AssistantReply key={responseId} text={text} streaming={streaming} interrupted={interrupted} report={report} />}
      {following.length > 0 && <div className={styles.attention}>{following.map((entry) => <Entry key={entry.key} entry={entry} conversation={conversation} report={report} />)}</div>}
    </div>}
  </section>;
}

export function ConversationTranscript({ snapshot, conversation, report, activity }: {
  snapshot: AppSnapshot; conversation: TaskView; report(error: string): void; activity?: string;
}): React.JSX.Element {
  const progress = snapshot.textProgress?.[conversation.id];
  const reasoning = snapshot.reasoningProgress?.[conversation.id];
  const entries = conversationTimeline(snapshot.messages.filter((message) => message.taskId === conversation.id),
    snapshot.operations.filter((operation) => operation.taskId === conversation.id),
    (snapshot.clarifications ?? []).filter((request) => request.taskId === conversation.id));
  const liveText = progress && !entries.some((entry) => entry.kind === 'message' && entry.value.streamId === progress.id) ? progress : undefined;
  const approvals = snapshot.approvals.filter((request) => request.taskId === conversation.id);
  const turns = conversationTurns(entries, { status: conversation.status, execution: snapshot.execution?.[conversation.id],
    pendingInteraction: approvals.length > 0 || snapshot.inputs.some((request) => request.taskId === conversation.id),
    liveReasoning: !!(reasoning?.reasoning.status === 'streaming' || liveText && !liveText.status) });
  if (!turns.length && (activity || liveText || reasoning)) turns.push({ key: 'earlier-context', entries: [], supplements: [], foldable: false, operationCount: 0, messageCount: 0, riskCount: 0, latest: true });
  const approvalOperations = new Set(approvals.map((request) => request.operationId));
  const agentRecords = (snapshot.subagentAgents ?? []).filter((record) => record.taskId === conversation.id);
  const agentActions = snapshot.subagentActions ?? {};
  const { byTurn, unmatched } = assignSubagentRecordsToTurns(turns, agentRecords.filter((record) => !subagentRecordIsLive(record)));
  const tailAgents = [...unmatched, ...agentRecords.filter(subagentRecordIsLive)];
  return <>{turns.map((turn) => <Turn key={`${conversation.id}:${turn.key}`} turn={turn} conversation={conversation}
    report={report} approvalOperations={approvalOperations} activity={turn.latest ? activity : undefined}
    liveText={turn.latest ? liveText : undefined} reasoning={turn.latest ? reasoning : undefined}
    agents={byTurn.get(turn.key)} agentActions={agentActions} />)}
    <SubagentAgentCards records={tailAgents} actions={agentActions} report={report} /></>;
}
