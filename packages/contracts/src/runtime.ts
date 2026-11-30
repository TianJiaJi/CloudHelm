import type { AppEvent, ClarificationAnswer, ApprovalView, HostCapabilityProfile, HostConnectionTestResult, HostView, InputRequestView, LocalScope, OperationView, ReviewMode, ReviewSelection, ResumeReason, TaskStatus, TaskView } from './index.js';

export interface RuntimeHost extends HostView {
  /** Main-derived from durable lineage; not a renderer field or execution permission. */
  riskDomainId?: string;
  /** Durable capability archive read by main; a possibly-stale planning hint
   * for the agent prompt, never execution authorization or a freshness proof. */
  archivedCapability?: { loginAs: string; observedAt: number; data: HostCapabilityProfile['data'] };
  secret?: string; credentials?: import('./host-settings.js').HostCredentials
}
/** Compatibility mapping is purpose-bound; a key passphrase is never a login password. */
export function runtimeSshCredentials(host: RuntimeHost): import('./host-settings.js').HostCredentials {
  return host.credentials ?? (host.auth === 'password' ? { password: host.secret } : host.auth === 'private-key' ? { passphrase: host.secret } : {});
}
export type RuntimeHostTestResult = HostConnectionTestResult;
export interface ManualFileRevision { sha256: string; mode: number; uid: number; gid: number; mtime: number }
export type ManualFileInspectResult = { status: 'opened'; text: string; writable: boolean; revision: ManualFileRevision }
  | { status: 'unavailable'; reason: import('./manual-file.js').ManualFileUnavailableReason };
export interface ManualSftpTarget { hostId: string; loginAs: string; connectionId: string; directory: string }
export interface RuntimeReviewProfile { selection: ReviewSelection; provider: string; modelId: string; baseUrl?: string; apiKey?: string; revision: number }
export interface RuntimeProfile { provider: string; modelId: string; baseUrl?: string; contextWindow?: number; maxTokens?: number;
  apiKey: string; credentialRevision?: string; jevKey?: string; reviewer?: RuntimeReviewProfile }

/** Worker-issued context versions; never accepted from renderer message metadata. */
export interface PreparedContext { beforeRevision: string; revision: string }

export type RuntimeCall =
  | { method: 'prepare-message'; taskId?: string; requestId: string; document: import('./message-content.js').MessageDocument; bodies: import('./message-content.js').ReferenceBody[]; skillContext?: string; profile: RuntimeProfile; usedTokens?: number; localScopes?: LocalScope[]; hosts?: HostView[] }
  | { method: 'cancel-message'; requestId: string }

  | { method: 'set-conversation-thinking'; taskId: string; level: import('./index.js').ThinkingLevel }
  | { method: 'answer-clarification'; taskId: string; requestId: string; answers: ClarificationAnswer[] }
  | { method: 'cancel-clarification'; taskId: string; requestId: string }
  | { method: 'restore-operations'; operations: Array<{ id: string; hostId: string }>; riskBindings?: Array<{ hostId: string; riskDomainId: string }> }
  | { method: 'prepare-operation-risk'; operationId: string; hostId: string }
  | { method: 'commit-operation-risk'; operation: OperationView }
  | { method: 'connect'; host: RuntimeHost; jump?: RuntimeHost; riskBindings?: Array<{ hostId: string; riskDomainId: string }> }
  | { method: 'test-host'; host: RuntimeHost; jump?: RuntimeHost }
  | { method: 'disconnect'; hostId: string }
  | { method: 'set-review-key'; jevKey?: string }
  | { method: 'set-review-profile'; taskId: string; reviewer: RuntimeReviewProfile }
  | { method: 'update-conversation-review-mode'; taskId: string; hostId: string; mode: ReviewMode; revision: number }
  | { method: 'request-ai-denial-review'; taskId: string; operationId: string }
  | { method: 'test-model'; profile: RuntimeProfile }
  | { method: 'set-conversation-model'; taskId: string; profile: RuntimeProfile }
  | { method: 'set-subagent-model'; taskId: string; profile?: RuntimeProfile }
  | { method: 'stop-operation'; taskId: string }
  | { method: 'spawn-subagent'; taskId: string; briefing: string; targetHostId: string; kind: import('./subagent-agent.js').SubagentAgentKind }
  | { method: 'send-subagent'; taskId: string; agentId: string; message: string }
  | { method: 'kill-subagent'; taskId: string; agentId: string }
  | { method: 'wait-subagent'; taskId: string; agentId: string; timeoutSeconds?: number }
  | { method: 'status-subagent'; taskId: string; agentId: string }
  | { method: 'answer-subagent'; taskId: string; answer: import('./subagent-agent.js').SubagentAnswerPayload }
  | { method: 'update-subagent-resources'; snapshot: import('./subagent-resources.js').SubagentResourceSnapshot;
      /** W4: main-agent direct MCP switch; non-boolean input fails closed to false, and only newly created sessions pick a change up. */
      mainAgentMcp?: boolean }
  | { method: 'has-task'; taskId: string }
  | { method: 'update-host-safety'; hostId: string; mode: ReviewMode; protectedReadPaths: string[]; protectedWritePaths: string[]; revision: number;
      /** Present only when this update carries a pre-authorization scope change: the full new scope, or null to clear it. */
      preauthorization?: import('./index.js').PreauthorizationScope | null }
  | { method: 'open-terminal'; hostId: string }
  | { method: 'close-terminal'; terminalId: string }
  | { method: 'terminal-input'; terminalId: string; data: string; humanIntent: boolean }
  | { method: 'stop-terminal'; terminalId: string }
  | { method: 'resize'; terminalId: string; cols: number; rows: number }
  | { method: 'list-remote'; hostId: string; path: string }
  | { method: 'prepare-manual-sftp'; hostId: string; directory: string }
  | { method: 'manual-file-download'; target: ManualSftpTarget; name: string; local: string }
  | { method: 'manual-file-inspect'; target: ManualSftpTarget; name: string }
  | { method: 'manual-file-save'; target: ManualSftpTarget; name: string; revision: ManualFileRevision; text: string }
  | { method: 'manual-file-change'; target: ManualSftpTarget; change: { kind: 'mkdir' | 'create' | 'delete'; name: string } | { kind: 'move'; name: string; destination: ManualSftpTarget; destinationName: string } }
  | { method: 'manual-sftp-upload'; target: ManualSftpTarget; paths: string[] }
  | { method: 'start-task'; intent?: string; document?: import('./message-content.js').MessageDocument; initialMessage?: string; thinkingLevel?: import('./index.js').ThinkingLevel; task: TaskView; hosts: RuntimeHost[]; profile: RuntimeProfile; subagentProfile?: RuntimeProfile; priorOperations?: OperationView[]; priorInputs?: import('./conversation-input.js').StoredConversationInput[]; sessionDirectory: string; restored?: boolean }
  | { method: 'authorize-task'; taskId: string; hosts: RuntimeHost[]; localScopes: LocalScope[]; prepared?: PreparedContext & { text: string } }
  | { method: 'cancel-queued-input'; taskId: string; inputId: string }
  | { method: 'task-message'; queueMode?: import('./conversation-input.js').ConversationInputKind; intent?: string; taskId: string; text: string; preparedRevision?: string; document?: import('./message-content.js').MessageDocument }
  | { method: 'decide-approval'; approvalId: string; approved: boolean }
  | { method: 'renew-approval'; approvalId: string }
  | { method: 'answer-input'; requestId: string; answer: string }
  | { method: 'cancel-input'; requestId: string }
  | { method: 'pause-task' | 'resume-task'; taskId: string }
  | { method: 'delete-task'; taskId: string };

export interface LogPage { text: string; nextCursor: number; more: boolean }

/** Final model wire payload captured for the opt-in local debug replay.
 * Never rendered, persisted to the app store, or forwarded to the renderer. */
export interface ModelPayloadRecord {
  taskId: string;
  purpose: 'conversation' | 'compaction' | 'subagent';
  transport?: string;
  payload: string;
  truncated: boolean;
  totalBytes: number;
}

export type RuntimeMessage =
  | import('./request-budget-runtime.js').BudgetRequestMessage
  | { budgetResult: import('./request-budget-runtime.js').BudgetResult }
  | { diagnostic: import('./diagnostics.js').DiagnosticRecord }
  | { replay: ModelPayloadRecord }
  | { commitOperation: { id: string; value: OperationView } }
  | { operationCommitResult: { id: string; taskId: string; operationId: string; committed: boolean } }
  | { commitInput: { id: string; value: import('./conversation-input.js').StoredConversationInput } }
  | { inputCommitResult: { id: string; taskId: string; inputId: string; committed: boolean } }
  | { readLog: { id: string; taskId: string; operationId: string; cursor: number } }
  | { logResult: { id: string; value?: LogPage; error?: string } }
  | { id: string; call: RuntimeCall }
  | { id: string; result?: unknown; error?: string; hostFingerprint?: string }
  | { event: AppEvent }
  | { event: { type: 'approval-open'; value: ApprovalView } }
  | { event: { type: 'approval-close'; id: string } }
  | { event: { type: 'approval-reminder'; id: string } }
  | { event: { type: 'input-open'; value: InputRequestView } }
  | { event: { type: 'input-close'; id: string } }
  | { event: { type: 'operation'; value: OperationView } }
  | { event: { type: 'task-status'; taskId: string; status: TaskStatus; summary?: string; resumeReason?: ResumeReason; requestCount?: number } }
  | { event: { type: 'host-status'; hostId: string; status: HostView['status'] } };

export interface HostSafetyConfig { mode: ReviewMode; protectedReadPaths: string[]; protectedWritePaths: string[] }
