import { OperationLog } from './operation-log.js';
import { ExecutionJobStatus } from './execution-job-status.js';
import { MessageContent } from './message-content.js';
import { PrivilegeFeedback } from './privilege-feedback.js';
import { VerificationChecks } from './verification-checks.js';
import { VerificationFactsCard, VerificationHistory } from './verification-facts-card.js';
import { ReasoningContent } from './reasoning-content.js';
import { useState } from 'react';
import type { AppSnapshot, OperationView, TaskView } from '@cloudhelm/contracts';
import { capture, Icon, statusLabel } from './ui-helpers.js';
import { useUi } from './store.js';
import { MarkdownMessage } from './markdown-message.js';
import { presentError } from './error-presentation.js';
import { copyEntries, copyText } from './clipboard.js';
import { openContextMenu, type ContextMenuEntry } from './context-menu.js';
import { Card, Button, Pill } from './ui/index.js';
import styles from './ui.module.css';

export function OperationCard({ operation, report }: { operation: OperationView; report(error: string): void }): React.JSX.Element {
  const terminal = useUi((state) => operation.logRef ? state.terminals[operation.logRef] : undefined);
  const [logOpen, setLogOpen] = useState(false);
  // A reused terminal's buffer can contain another operation. Read only this operation's log.
  const output = operation.outputTail;
  const statuses = { proposed: '审核中', approved: '已批准', running: '执行中', succeeded: '已完成', failed: '执行失败', denied: '已拦截', unknown: '结果待核验' };
  function menuEntries(): ContextMenuEntry[] {
    const entries: ContextMenuEntry[] = [{ id: 'copy-command', label: '复制命令', icon: 'copy', run: () => void copyText(operation.preview) }];
    if (output) entries.push({ id: 'copy-output', label: '复制输出', icon: 'copy', run: () => void copyText(output) });
    entries.push({ id: 'd1', separator: true });
    if (terminal) entries.push({ id: 'open-terminal', label: '打开 AI 终端', icon: 'terminal', run: () => useUi.getState().openTerminal(terminal.id) });
    if (operation.logRef) entries.push({ id: 'log', label: '查看日志',
      run: () => setLogOpen(true) });
    return entries;
  }
  return <Card as="section" tone="surface" className={styles.operationCard} onContextMenu={(event) => openContextMenu(event, menuEntries(), '操作详情')}>
    <div className={styles.cardTitle}><Icon name="terminal" /><strong>{operation.kind === 'command' ? '远程命令' : '文件操作'}</strong><small>{operation.reconciliation?.kind === 'risk-accepted' ? '风险已接管' : statuses[operation.status]}</small></div>
    <pre className={styles.command}>{operation.preview}</pre>
    <small>操作 {operation.id}{operation.logRef ? ` · 终端 ${operation.logRef}` : ''}</small>
    <ExecutionJobStatus operation={operation} report={report} />
    <PrivilegeFeedback value={operation.privilege} />
    {output && <pre className={styles.outputTail}>{output.slice(-1600)}</pre>}
    {operation.manualReviewAvailable && operation.ruleId === 'ai-review-deny' && <div className={styles.cardActions}>
      <Button size="compact" onClick={() => void capture(() => window.cloudhelm.requestAiDenialReview(operation.taskId, operation.id), report)}>申请人工复核这次操作</Button>
    </div>}
    <details><summary>操作详情{operation.exitCode !== undefined ? ` · 退出码 ${operation.exitCode}` : ''}</summary>
      {operation.interruption && <p>用户主动中断（{operation.interruption.source === 'ctrl-c' ? 'Ctrl+C' : operation.interruption.source === 'terminal-close' ? '关闭终端' : '停止按钮'}）；{operation.status === 'unknown' ? '远端结果待核验' : `实际退出码：${operation.exitCode ?? '待确认'}`}。</p>}
      {operation.reason && <p>{operation.reason}</p>}{operation.reconciliation?.kind === 'risk-accepted' && <p>用户已逐条接管未知结果风险：{operation.reconciliation.explanation}。这不是成功证据，也未执行新命令。</p>}{operation.model && <small>{operation.model.provider} · {operation.model.modelId}</small>}
      <div className={styles.cardActions}>{terminal && <Button size="compact" onClick={() => useUi.getState().openTerminal(terminal.id)}><Icon name="terminal" />打开 AI 终端</Button>}
        <Button size="compact" onClick={() => setLogOpen(true)}>查看操作日志</Button></div>
    </details>
    {operation.status === 'running' && !logOpen && <Button variant="ghost" size="compact" onClick={() => setLogOpen(true)}>查看增量日志</Button>}
    {logOpen && <><Button variant="ghost" size="compact" onClick={() => setLogOpen(false)}>收起日志</Button><OperationLog key={operation.id} taskId={operation.taskId} operationId={operation.id}
      live={operation.status === 'running'} report={report} /></>}
  </Card>;
}

export function VerificationCard({ conversation, report, compact = false }: { conversation: TaskView; report(error: string): void; compact?: boolean }): React.JSX.Element | null {
  // The answer is the result. Evidence is opt-in; pending recovery has its own
  // backend-driven controls and must not become a second generic verdict.
  if (compact && conversation.status !== 'failed') return null;
  if (conversation.report?.facts && conversation.status !== 'failed') return <VerificationFactsCard conversation={conversation} value={conversation.report} report={report} />;
  const failure = conversation.status === 'failed' ? presentError(conversation.summary) : null;
  const conclusion = failure?.description ?? conversation.report?.summary ?? conversation.summary ?? '';
  return <Card as="section" tone={failure ? 'warning' : 'accent'} className={styles.reviewCard}
    role={failure ? 'alert' : undefined}
    onContextMenu={(event) => openContextMenu(event, copyEntries('复制结论', conclusion, report), '验证结论')}>
    <div className={styles.cardTitle}><Icon name="shield" /><strong>{failure?.title ?? (conversation.report ? '历史报告 · 模型判断' : '历史操作记录')}</strong></div>
    <p>{conclusion || '此历史记录未保存结果说明。'}</p>
    <VerificationChecks value={conversation.report} />
    {failure && conversation.report?.facts && <VerificationFactsCard conversation={conversation} value={conversation.report} report={report} />}
    {failure ? <details><summary>查看错误详情</summary><pre className={styles.outputTail}>{failure.details}</pre></details>
      : conversation.report?.access.map((address) => <code className={styles.access} key={address}>{address}</code>)}
    <div className={styles.cardActions}>
      <Button size="compact" onClick={() => useUi.getState().openReport(conversation.id)}>{failure ? '查看执行详情' : '查看完整报告'}</Button>
    </div>
  </Card>;
}

export function ReportPage({ conversation, operations, report, messages, selectedConversationId }: {
  conversation: TaskView; operations: OperationView[]; report(error: string): void;
  messages: AppSnapshot['messages']; selectedConversationId: string | null;
}): React.JSX.Element {
  const shown = messages.filter((message) => message.taskId === conversation.id);
  // The chat surface already renders this conversation's transcript; the report
  // keeps it only when reviewing another conversation's full record, so the
  // execution details never duplicate the main chat.
  const transcript = conversation.id !== selectedConversationId;
  return <section className={styles.reportPage}>
    <div className={styles.pageHead}><div><small>AI 对话详情</small><h2>{conversation.goal}</h2></div><Pill>{statusLabel[conversation.status]}</Pill></div>
    {!conversation.report && (conversation.status === 'failed' || conversation.status === 'answered' && conversation.verificationState?.status === 'unverified') && <VerificationCard conversation={conversation} report={report} />}
    {conversation.report && <>
      <VerificationCard conversation={conversation} report={report} />
      <h3>变更</h3><ul>{conversation.report.changes.map((item) => <li key={item}>{item}</li>)}</ul>
      <h3>恢复说明</h3><ul>{conversation.report.recovery.map((item) => <li key={item}>{item}</li>)}</ul>
      <h3>验证证据</h3>{operations.filter((operation) => conversation.report?.evidenceOperationIds.includes(operation.id)).map((operation) => <OperationCard key={operation.id} operation={operation} report={report} />)}
    </>}
    <VerificationHistory values={conversation.verificationHistory} />
    {transcript && <><h3>对话记录</h3>{shown.map((message, index) => <article className={styles.message} key={`${message.createdAt}:${index}`}
      onContextMenu={(event) => openContextMenu(event, copyEntries('复制文本', message.text, report), '消息操作')}>
      <strong>{message.role === 'user' ? '你' : message.role === 'agent' ? 'CloudHelm' : '系统'}</strong>{message.role === 'agent' ? <><ReasoningContent value={message.reasoning} />{message.text && <MarkdownMessage text={message.text} />}</> : message.document ? <MessageContent document={message.document} /> : <p>{message.text}</p>}</article>)}</>}
    {!!operations.length && <details><summary>全部操作（{operations.length}）</summary>{operations.map((operation) => <OperationCard key={operation.id} operation={operation} report={report} />)}</details>}
    {!transcript && !conversation.report && !operations.length && <p className={styles.notice}>对话内容见主聊天；此页只保留执行与验证记录。</p>}
  </section>;
}
