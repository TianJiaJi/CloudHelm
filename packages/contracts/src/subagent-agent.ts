/** v1.5 local general-purpose subagent agent contracts: state machine, mirror
 * events, receipt projection and delegate tool result shapes. The backend
 * ledger is the single authority; renderers only project. Structural receipt
 * validation authority lives in `@cloudhelm/core` (subagent-receipt); this
 * file carries the cross-process projection, kept in lockstep by tests. */

export type SubagentAgentKind = 'prepare' | 'research';

/** Eight-state lifecycle: running/needs_input/idle are live states;
 * done/failed/recycled/killed/interrupted are terminal. */
export type SubagentAgentStatus =
  | 'running' | 'needs_input' | 'idle'
  | 'done' | 'failed' | 'recycled' | 'killed' | 'interrupted';

/** Mirrored action summary: text passes redactOutput and is truncated to
 * 2000 characters; the complete original lives only in the per-agent
 * session.jsonl (replayable). */
export interface SubagentActionEvent {
  agentId: string;
  taskId: string;
  kind: 'command' | 'file-write' | 'push' | 'request';
  text: string;
  isError?: boolean;
  durationMs?: number;
  createdAt: number;
}

/** Per-artifact push outcome riding on a receipt: `uploaded` carries the
 * actually uploaded values; exists/denied/failed carry the pre-hash values
 * so the main agent's post-hoc verification stays auditable. */
export interface SubagentArtifactPushResult {
  status: 'uploaded' | 'exists' | 'denied' | 'failed';
  remotePath: string;
  bytes: number;
  sha256: string;
}

export interface SubagentReceiptArtifact {
  path: string;
  bytes: number;
  sha256: string;
  push?: SubagentArtifactPushResult;
}

export interface SubagentPrepareReceipt {
  kind: 'prepare';
  artifacts: SubagentReceiptArtifact[];
  verification: { checks: string[]; results: string };
  modifications: string[];
}

export interface SubagentResearchReceipt {
  kind: 'research';
  conclusion: string;
  evidence: string[];
  alternatives: string[];
  validity: string;
}

export type SubagentReceipt = SubagentPrepareReceipt | SubagentResearchReceipt;

/** Currently pending ask_main question (ledger `pendingQuestion`). */
export interface SubagentPendingQuestion {
  question: string;
  options?: string[];
  askedAt: number;
}

/** Ledger record: held by the worker, persisted by main, projected in the
 * snapshot. `receipt` and `pendingQuestion` are the two durable adjudication
 * fields — delegate_wait/delegate_status always read from the ledger. */
export interface SubagentAgentRecord {
  agentId: string;
  taskId: string;
  briefing: string;
  targetHostId: string;
  kind: SubagentAgentKind;
  status: SubagentAgentStatus;
  createdAt: number;
  finishedAt?: number;
  receipt?: SubagentReceipt;
  pendingQuestion?: SubagentPendingQuestion;
  /** Failure cause for status 'failed'; projection only, never a secret. */
  error?: string;
}

/** delegate_wait structured result: done carries the ledger receipt,
 * needs_input the pending question (returned immediately, never blocking),
 * running the timeout summary with the latest action; archived states return
 * directly. */
export type DelegateWaitResult =
  | { status: 'done'; receipt: SubagentReceipt }
  | { status: 'needs_input'; question: string; options?: string[] }
  | { status: 'running'; elapsedMs: number; latestAction?: SubagentActionEvent }
  | { status: 'idle' }
  | { status: 'failed'; error?: string }
  | { status: 'recycled' }
  | { status: 'killed' }
  | { status: 'interrupted' };

/** delegate_status immediate snapshot; never blocks. */
export interface DelegateStatusResult {
  status: SubagentAgentStatus;
  recentActions: SubagentActionEvent[];
  receipt?: SubagentReceipt;
  pendingQuestion?: SubagentPendingQuestion;
}

/** User adjudication payload for the needs_input card direct-answer entry
 * (renderer → IPC → runtime call `answer-subagent`); never routed through
 * the main agent model. */
export interface SubagentAnswerPayload {
  agentId: string;
  answer: string;
}
