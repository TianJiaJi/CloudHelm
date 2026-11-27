/** Shell tool contract (spec v1.3 §3): terminals and jobs are system-managed
 * references. The model holds IDs only and derives every fact from structured
 * results; identity, credentials and dispatch channels never cross this line. */

export type ShellIdentity = 'login' | 'root';

export type ShellJobStatus = 'reviewing' | 'running' | 'done' | 'failed' | 'unknown';

/** Fixed refusal codes (spec v1.3 §13); diagnostics only, never carry content. */
export type ShellErrorCode =
  | 'host-unreachable'
  | 'host-not-found'
  | 'identity-unavailable'
  | 'auth-failed'
  | 'terminal-gone'
  | 'terminal-busy'
  | 'terminal-limit-reached'
  | 'no-foreground-job'
  | 'credential-pending'
  | 'waiting-for-credential'
  | 'path-not-found'
  | 'permission-denied'
  | 'target-exists'
  | 'job-not-found';

/** Adjudicated constants (user-confirmed); single source for every layer. */
export const TERMINAL_LIMIT_PER_TASK = 4;
export const SNAPSHOT_DEFAULT_LINES = 200;
export const SNAPSHOT_MAX_LINES = 500;
export const IDLE_RECYCLE_MS = 10 * 60_000;
export const TASK_END_GRACE_MS = 30_000;
export const OUTPUT_TAIL_BYTES = 8 * 1024;
export const EXEC_DEFAULT_TIMEOUT_MS = 30_000;
export const WAIT_MAX_MS = 120_000;
export const INTERACTION_EARLY_EXIT_IDLE_MS = 2_000;
export const SNAPSHOT_NOTE_RUNNING_MS = 5 * 60_000;
export const SNAPSHOT_STALL_NOTE_COUNT = 5;
export const SEND_KEY_INTERVAL_MS = 50;
export const SEND_TEXT_MAX_BYTES = 4096;
export const SEND_KEYS_MAX = 32;
export const JOB_OUTPUT_RING_BYTES = 512 * 1024;

/** Neutral advisory note (spec v1.3 §3.3): facts and options, no verdict. */
export const SNAPSHOT_STALL_NOTE =
  '该作业已运行较久或近期快照均无新输出。这是一条中性提示：请确认作业是否仍在有效推进，可继续观察、等待完成，或经审核主动终止。';

/** Credential channel notes (spec v1.3 §5): facts only; no secret ever appears. */
export const CREDENTIAL_WINDOW_NOTE =
  '作业正等待凭据：系统的私有认证通道已接管（命中缓存会自动应答，否则会弹出用户专用输入框）。请等待完成，不要向该终端发送任何输入。';
export const CREDENTIAL_PROMPT_NOTE =
  '输出末尾出现凭据提示。该提示不经系统的私有认证通道，AI 不能也不应通过 send 输入凭据；请改用非交互形式（例如 sudo 非交互通道），或经审核终止该作业后换路。';
export const CREDENTIAL_AUTOFILL_NOTE = '凭据已由系统自动应答（密码未经过 AI、事件流或日志）。';

export interface ShellProcFacts {
  pid?: number;
  alive?: boolean;
  childCount?: number;
  listening?: number[];
  cpuPct?: number;
  memBytes?: number;
  hasTty?: boolean;
}

export interface ShellTerminalSummary {
  terminalId: string;
  hostId: string;
  identity: ShellIdentity;
  label?: string;
  busy: boolean;
  runningJob?: string;
}

export interface ShellJobSummary {
  jobId: string;
  terminalId?: string;
  hostId: string;
  command: string;
  background: boolean;
  status: ShellJobStatus;
  exitCode?: number | null;
  startedAt: number;
  durationMs?: number;
  /** Terminal label from the acquiring call; facts only, never authority. */
  label?: string;
}

/** Structured shell-domain failure; message is guidance, never content. */
export interface ShellError {
  status: 'failed';
  code: ShellErrorCode | 'invalid-action';
  message: string;
  terminalId?: string;
  jobId?: string;
  terminals?: ShellTerminalSummary[];
}

export interface AcquireResult {
  status: 'acquired';
  terminalId: string;
  hostId: string;
  identity: ShellIdentity;
  label?: string;
  reused: boolean;
}

export interface ExecDone {
  status: 'done';
  jobId: string;
  terminalId?: string;
  exitCode: number | null;
  durationMs: number;
  outputTail: string;
  outputLines: number;
}

export interface ExecRunning {
  status: 'running';
  jobId: string;
  terminalId?: string;
  note: string;
  /** A system credential window is currently open for this job (spec v1.3 §5). */
  waitingForCredential?: boolean;
}

export interface ExecStarted {
  status: 'started';
  jobId: string;
  terminalId?: string;
  pid?: number;
  note: string;
}

export type ExecResult = ExecDone | ExecRunning | ExecStarted | ShellError;

export type ParseConfidence = 'full' | 'partial' | 'failed';

export interface SnapshotResult {
  status: 'ok';
  jobId: string;
  jobStatus: ShellJobStatus;
  lines: string[];
  fromLine: number;
  totalLines: number;
  truncated: boolean;
  raw: boolean;
  parseConfidence: ParseConfidence;
  proc?: ShellProcFacts;
  note?: string;
  /** A credential request is pending for this job (spec v1.3 §5). */
  waitingForCredential?: boolean;
}

export interface SendResult {
  status: 'sent';
  terminalId: string;
  jobId?: string;
  bytes: number;
  keyCount: number;
}

export interface WaitResult {
  status: 'all-finished' | 'matched' | 'timeout';
  jobs: ShellJobSummary[];
  waitedMs: number;
  matchedJobId?: string;
}

export interface KillResult {
  status: 'kill-requested';
  jobId: string;
  signal: 'SIGINT';
  alive: boolean;
  alreadyRequested?: boolean;
}

export interface DestroyResult {
  status: 'destroyed';
  terminalId: string;
}

/** Late job completion riding along on the next tool result (spec v1.3 §3.7). */
export interface ShellJobEvent {
  jobId: string;
  event: 'finished';
  exitCode: number | null;
  durationMs: number;
}
