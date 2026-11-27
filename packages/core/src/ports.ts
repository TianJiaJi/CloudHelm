import type { ApprovalRequest, CommandAnalysis, ExecutionFailureFact, InputRequest, OperationResult, ProposedOperation, SafetyDecision } from './model.js';

import type { OperationImpact } from './operation-impact.js';

export interface CommandAnalyzer {
  analyze(command: string): Promise<CommandAnalysis>;
}

export interface ScriptInspector {
  inspect(operation: ProposedOperation & { kind: 'command' }, scriptPath: string): Promise<{ source: string; sha256: string }>;
  verify(operation: ProposedOperation & { kind: 'command' }, scriptPath: string, sha256: string): Promise<boolean>;
}

export interface RiskEvaluator {
  evaluate(operation: ProposedOperation, analysis: CommandAnalysis | undefined,
    context?: { classification: SafetyDecision; inspectedScriptSha256?: string; impactAnalysis?: OperationImpact },
    signal?: AbortSignal): Promise<RiskAssessment | RiskAssessment['verdict']>;
}

export interface RiskAssessment {
  verdict: 'allow' | 'review' | 'deny' | 'error';
  reason?: string;
  reviewer?: string;
}

export interface ApprovalRequester {
  /** Boolean means an explicit human decision only. Timeout/cancel/stale
   * adapters reject with ApprovalInterruptedError instead of resolving false. */
  requestApproval(request: ApprovalRequest): Promise<boolean>;
  cancelApproval?(requestId: string): void;
  /** Extends only the wait window within its hard ceiling; never rebinds content. */
  extendApproval?(requestId: string, extendMs: number): Promise<{ expiresAt: number; hardExpiresAt: number } | undefined>;
}

/** Trusted supervised-process observation. Not proof of target authentication or readiness. */
export interface ProcessStartedEvent {
  pid: number;
  /** Native-background launch facts, backend-rendered; absent on other channels. */
  logPath?: string;
  /** /proc/<pid>/stat starttime (field 22), bound to the observed PID against reuse. */
  processStartTime?: number;
}

export interface NativeStartTarget {
  hostId: string;
  command: string;
  cwd: string;
}

/** The reviewed structured-write destination: one resolved target path, the
 * operation kind and the exact content hash that may be sent (delete-path
 * binds the path only). */
export interface FileStartTarget {
  hostId: string;
  path: string;
  operationKind: 'upload' | 'write-file' | 'delete-path';
  contentSha256?: string;
}

export interface ExecutionOptions {
  /** Private backend callback: never serialize file contents into ordinary logs. */
  onFileInspection?: (snapshot: import('./file-transaction.js').FileInspection) => void;
  /** Minted only by SafetyGate's deterministic read-only classification. */
  readOnly?: boolean;
  /** Backend facts only, not a grant to bypass isAuthorized or host locks. */
  impactAnalysis?: OperationImpact;
  /** Queue/executor entry admission, including approval time limits. Never a liveness check. */
  canEnterExecutor?: () => boolean;
  /** Private single-use claim matched against the actual native-exec destination and text. */
  claimStart?: (target: NativeStartTarget) => boolean;
  /** Private single-use claim matched against the actual structured SFTP write destination. */
  claimFileStart?: (target: FileStartTarget) => boolean;
  /** Synchronous current-context check; remains valid for already-started work beyond approval expiry. */
  isAuthorized?: () => boolean;
  /** Trusted supervised-process observation. Not proof of target authentication or readiness. */
  onProcessStarted?: (event: ProcessStartedEvent) => void;
}

export interface OperationExecutor {
  /** Driver availability only, not a grant or proof that a host supports metadata preservation. */
  readonly supportsFileTransactions?: boolean;
  /** Control may target a live operation, never bypass a different/unknown host write lock. */
  canControlOperation?(hostId: string, operationId: string): boolean;
  reconcile?(hostId: string, operationId: string): boolean;
  execute(operation: ProposedOperation, fingerprint: string, signal?: AbortSignal, options?: ExecutionOptions): Promise<OperationResult>;
}

export interface OperationAudit {
  proposed(operation: ProposedOperation, fingerprint: string): Promise<void>;
  classified?(operationId: string, readOnly: boolean, impact?: OperationImpact): Promise<void>;
  decided(operationId: string, decision: SafetyDecision, fingerprint: string): Promise<void>;
  completed(result: OperationResult): Promise<void>;
}

export interface InputPresenter {
  requestInput(request: InputRequest): Promise<string | null>;
}

export interface TerminalLease {
  currentGeneration(terminalId: string): number;
  isAgentOwner(terminalId: string): boolean;
}

export interface CommandExecutionOptions {
  sudoAuthorization?: boolean;
  publishRecipe?: import('./publish-plan.js').PublishRecipe;
  executionChannel?: 'native-exec' | 'native-pty' | 'native-background';
  claimStart?: (target: NativeStartTarget) => boolean;
}

export interface RawTerminal {
  /** Trusted process-transport event, never inferred from command output or model settlement. */
  onProcessStarted?(listener: (event: ProcessStartedEvent) => void): void;
  /** Dedicated control protocol for the currently observed process, never ordinary stdin. */
  interrupt?(expectedPid: number): Promise<'sent' | 'already-exited'>;
  /** Manual-shell directory projection; never grants an Agent lease. */
  onCwd?(listener: (directory: string) => void): void;
  onCommand?(listener: (event: { phase: 'start' | 'end' | 'unavailable'; command?: string; exitCode?: number }) => void): void;
  /** Separate process/control channel; command text is never rewritten as terminal input. */
  execute?(command: string, cwd: string, isAuthorized: () => boolean, options?: CommandExecutionOptions): Promise<void>;
  onExecutionFailure?(listener: (failure: ExecutionFailureFact) => void): void;
  onExit?(listener: (exitCode: number | undefined) => void): void;
  /** Bounded foreground run observation expired; the command stays pending for a late exit observation. */
  onObservationTimeout?(listener: () => void): void;
  /** Prompt/command echo for the terminal only, separate from captured command output. */
  onDisplay?(listener: (data: string) => void): void;
  onAuthentication?(listener: (challenge: { id: string; prompt?: string }) => void): void;
  answerAuthentication?(id: string, answer: string | null): boolean;
  takeOver?(): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
  /** 'pipe' marks non-PTY stdout/stderr. The payload must remain unmodified for capture. */
  onData(listener: (data: string, mode?: 'pipe') => void): void;
  onClose(listener: () => void): void;
}
