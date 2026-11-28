import { operationNeedsVerification, type AppSnapshot, type HostView, type TaskView } from '@cloudhelm/contracts';
import { ClarificationCard } from './clarification-card.js';
import { presentError } from './error-presentation.js';
import { ApprovalCard, InputCard } from './interaction-cards.js';
import { DiagnosisNotice, RecoveryCard } from './recovery-card.js';
import { RequestBudgetCard } from './request-budget-card.js';
import { capture, Icon } from './ui-helpers.js';
import { VerificationCard } from './workspace-pages.js';
import styles from './agent-panel.module.css';
import ui from './ui.module.css';

/** Active interactions have one home and are never gated by a transcript disclosure. */
export function ConversationActionsDock({ snapshot, host, conversation, running, hiddenInputs, openInput, report }: {
  snapshot: AppSnapshot; host?: HostView; conversation: TaskView; running: boolean;
  hiddenInputs: string[]; openInput(id: string): void; report(error: string): void;
}): React.JSX.Element {
  const approvals = snapshot.approvals.filter((item) => item.taskId === conversation.id);
  const inputs = snapshot.inputs.filter((item) => item.taskId === conversation.id);
  const questions = (snapshot.clarifications ?? []).filter((item) => item.taskId === conversation.id && item.status === 'pending');
  const privateInput = inputs.filter((item) => item.kind === 'secret' || item.kind === 'otp');
  const execution = snapshot.execution?.[conversation.id];
  const canResume = conversation.session && !running && conversation.resumeReason && conversation.resumeReason !== 'report'
    && (!conversation.budget || conversation.budget.roundUsed < conversation.budget.roundLimit)
    && ['paused', 'failed', 'human-control', 'recovering'].includes(conversation.status);
  const riskReceipt = conversation.status === 'paused' && conversation.resumeReason === 'verify' && host
    && snapshot.operations.some((item) => item.taskId === conversation.id && item.hostId === host.id && item.reconciliation?.kind === 'risk-accepted')
    && !snapshot.operations.some((item) => item.hostId === host.id && operationNeedsVerification(item));
  const needsUser = approvals.length + inputs.length + questions.length;
  const remoteUnknown = execution?.remote === 'unknown';
  const remoteStillRunning = execution?.model === 'idle' && execution.remote === 'running';
  const hostName = (id: string): string => snapshot.hosts.find((item) => item.id === id)?.label ?? id;
  return <section className={styles.actionDock} aria-label="对话待处理事项">
    {needsUser > 0 && <div className={styles.actionDockTitle}><Icon name="shield" size={15} /><strong>等你处理</strong><small>{needsUser} 项</small></div>}
    {(remoteUnknown || remoteStillRunning) && <p className={styles.actionWarning} role="status"><Icon name="terminal" size={14} />
      {remoteUnknown ? `${execution?.model === 'idle' ? '模型已停止；' : ''}远端结果待核验，请勿重复执行。` : '模型已停止；尚未确认远端命令退出。'}</p>}
    {host && <RecoveryCard snapshot={snapshot} hostId={host.id} conversation={conversation} report={report} />}
    {approvals.map((approval) => <ApprovalCard key={approval.id} approval={approval} host={hostName(approval.hostId)} report={report} />)}
    {questions.map((request) => <ClarificationCard key={request.id} request={request} />)}
    {inputs.filter((item) => item.kind !== 'secret' && item.kind !== 'otp').map((input) => <InputCard key={input.id} input={input} host={hostName(input.hostId)} report={report} />)}
    {privateInput.filter((input) => hiddenInputs.includes(input.id)).map((input) => <button type="button" className={ui.pendingInput} key={input.id}
      onClick={() => openInput(input.id)}><Icon name="shield" />{input.title} · 填写</button>)}
    <DiagnosisNotice reason={execution?.diagnosisRestriction} running={running} />
    {riskReceipt && <p className={styles.actionWarning} role="status">风险已接管，但 AI 不会自动运行；可选择「继续 AI」或发送消息。原命令不会自动重放。</p>}
    {conversation.summary && ['paused', 'recovering'].includes(conversation.status)
      && <p className={styles.actionWarning} role="alert">{presentError(conversation.summary).description}</p>}
    <RequestBudgetCard mode="action" task={conversation} execution={execution} report={report} />
    {conversation.status === 'failed' && <VerificationCard conversation={conversation} report={report} compact />}
    {canResume && <button type="button" className={styles.resumeButton} onClick={() => void capture(() => window.cloudhelm.resumeConversation(conversation.id), report)}>
      <Icon name="play" size={13} />继续 AI</button>}
  </section>;
}
