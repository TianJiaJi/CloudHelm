import { randomUUID } from 'node:crypto';
import { probeProcess, TerminalScreen } from '@cloudhelm/adapters';
import type { SafetyGate, TerminalManager } from '@cloudhelm/application';
import {
  CREDENTIAL_AUTOFILL_NOTE, CREDENTIAL_PROMPT_NOTE, CREDENTIAL_WINDOW_NOTE, EXEC_DEFAULT_TIMEOUT_MS, IDLE_RECYCLE_MS,
  INTERACTION_EARLY_EXIT_IDLE_MS, JOB_OUTPUT_RING_BYTES, matchCredentialPrompt,
  OUTPUT_TAIL_BYTES, planSendInput, SEND_KEY_INTERVAL_MS, SNAPSHOT_DEFAULT_LINES, SNAPSHOT_MAX_LINES,
  SNAPSHOT_NOTE_RUNNING_MS, SNAPSHOT_STALL_NOTE, SNAPSHOT_STALL_NOTE_COUNT, TERMINAL_LIMIT_PER_TASK,
  validBackgroundLogPath, WAIT_MAX_MS, processControlReviewCommand,
  type AcquireResult, type DestroyResult, type ExecDone, type ExecResult, type ExecStarted,
  type KillResult, type OperationExecutor, type OperationScope, type ProposedOperation, type SendResult,
  type ShellError, type ShellIdentity, type ShellJobEvent, type ShellJobStatus, type ShellJobSummary,
  type ShellProcFacts, type ShellTerminalSummary, type SnapshotResult, type WaitResult
} from '@cloudhelm/core';
import type { ExecutionJobSnapshot } from '@cloudhelm/core';
import type { OperationView } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import type { BackgroundOperations } from './background-operations.js';
import { feedbackTail, stripSudoRetryNoise } from './operation-feedback.js';
import type { RemoteToolDependencies } from './remote-tool-dependencies.js';

type Feedback = Awaited<ReturnType<RemoteToolDependencies['runOperation']>>;

export interface ShellRuntimeDeps {
  taskId: string;
  hosts: RuntimeHost[];
  terminal: TerminalManager;
  executor: OperationExecutor;
  background: BackgroundOperations;
  ensureTerminal(hostId: string): Promise<string>;
  scope(host: RuntimeHost, terminalId: string, cwd?: string): OperationScope;
  runOperation: RemoteToolDependencies['runOperation'];
  createGate(executor?: OperationExecutor): SafetyGate;
  operations(): OperationView[];
  assertActive(): void;
  /** Read-only fixed probe channel (background log paging, proc facts). */
  probeExec?(hostId: string, command: string): Promise<{ exitCode: number; output: string }>;
}

interface TerminalRegistration {
  terminalId: string;
  hostId: string;
  identity: ShellIdentity;
  label?: string;
  purpose?: string;
  lastActivityAt: number;
}

interface BackgroundShellJob {
  kind: 'background';
  jobId: string;
  hostId: string;
  terminalId: string;
  command: string;
  startedAt: number;
}

/** Foreground job: output captured in a bounded ring; screen parses TUI frames. */
class ForegroundShellJob {
  readonly kind = 'foreground' as const;
  status: ShellJobStatus = 'reviewing';
  exitCode: number | null = null;
  readonly startedAt = Date.now();
  endedAt?: number;
  durationMs?: number;
  dispatchedAt?: number;
  lastOutputAt = 0;
  killRequested = false;
  deliveredRunning = false;
  ringTrimmed = false;
  stallCount = 0;
  lastSnapshotChars = -1;
  /** System credential window armed for this operation (observation only). */
  authWindowOpen = false;
  /** Pattern id of a live credential prompt in the output tail (no secret). */
  credentialPromptId?: string;
  /** Cached credential auto-answered through the private channel (timestamp). */
  credentialAutofilledAt?: number;
  private ring: string[] = [];
  private ringBytes = 0;
  screen?: TerminalScreen;

  constructor(readonly jobId: string, readonly operationId: string, readonly hostId: string,
    readonly terminalId: string, readonly command: string) {}

  get active(): boolean { return this.status === 'reviewing' || this.status === 'running'; }

  push(data: string): void {
    this.lastOutputAt = Date.now();
    this.ring.push(data);
    this.ringBytes += Buffer.byteLength(data, 'utf8');
    while (this.ringBytes > JOB_OUTPUT_RING_BYTES && this.ring.length > 1) {
      const front = this.ring[0] ?? '';
      this.ringBytes -= Buffer.byteLength(front, 'utf8');
      this.ring.shift();
      this.ringTrimmed = true;
    }
    if (this.screen !== undefined || TerminalScreen.needsScreen(data)) {
      this.screen ??= new TerminalScreen();
      this.screen.push(data);
    }
  }

  text(): string { return this.ring.join(''); }

  tail(bytes: number): string {
    const text = this.text();
    if (Buffer.byteLength(text, 'utf8') <= bytes) return text;
    const buffer = Buffer.from(text, 'utf8');
    return buffer.subarray(buffer.length - bytes).toString('utf8');
  }
}

type ShellJobEntry = ForegroundShellJob | BackgroundShellJob;

const TERMINAL_JOB_STATUSES: readonly ShellJobStatus[] = ['done', 'failed', 'unknown'];
const POLL_MS = 500;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

function executionJobOf(value: unknown): ExecutionJobSnapshot | undefined {
  if (value !== null && typeof value === 'object' && 'executionJob' in value) {
    const job = (value as { executionJob?: unknown }).executionJob;
    if (job !== null && typeof job === 'object' && 'jobId' in job && 'status' in job) return job as ExecutionJobSnapshot;
  }
  return undefined;
}

function backgroundJobStatus(job: ExecutionJobSnapshot): ShellJobStatus {
  if (job.notStarted) return 'failed';
  if (job.status === 'unknown') return 'unknown';
  if (job.status === 'starting' || job.status === 'running' || job.status === 'stop-requested') return 'running';
  // 'exited' and 'failed' both mean an exit code was observed; exitCode tells the story.
  return 'done';
}

/** A blocked dispatch keeps its structured refusal code (allowlisted shape,
 * diagnostics only); without one the generic approval refusal stands. */
function refusalSuffix(feedback: Feedback): string {
  const code = (feedback.details as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^[a-z0-9-]{1,64}$/u.test(code) && code !== 'permission-denied' ? `（${code}）` : '';
}

/** A blocked or denied dispatch keeps a bounded excerpt of its original
 * guidance (why it was refused, what to do instead) so the model can act on
 * the refusal; the structured code stays the only machine-readable fact. */
function refusalGuidance(feedback: Feedback): string {
  const text = feedback.content.find((part) => part.type === 'text')?.text ?? '';
  const guidance = text.split('\n').filter((line) => line.trim().length > 0
    && !line.startsWith('Operation ID:') && !line.startsWith('{')).join('\n');
  const bounded = feedbackTail(guidance, 1024).text;
  return bounded ? `\n${bounded}` : '';
}

/** Shell orchestration (spec v1.3 §3): terminals and jobs are backend-owned
 * references. Every remote change still routes through SafetyGate; the
 * runtime adds observation (early-exit to running, snapshots, job events)
 * without granting any new write authority. */
export class ShellRuntime {
  private readonly terminals = new Map<string, TerminalRegistration>();
  private readonly jobs = new Map<string, ShellJobEntry>();
  private readonly listeners = new Map<string, { unsubscribe(): void; authUnsubscribe?(): void; refs: Set<string>; authWindowOpen: boolean }>();
  private readonly notifications: ShellJobEvent[] = [];

  constructor(private readonly deps: ShellRuntimeDeps) {}

  terminalsSummary(): ShellTerminalSummary[] {
    return [...this.terminals.values()].map((entry) => ({
      terminalId: entry.terminalId, hostId: entry.hostId, identity: entry.identity,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      busy: this.deps.terminal.pendingOperation(entry.terminalId) !== undefined,
      runningJob: this.runningJobOf(entry.terminalId)
    }));
  }

  jobSummaries(): ShellJobSummary[] {
    return [...this.jobs.keys()].map((jobId) => this.jobSummary(jobId)).filter((job): job is ShellJobSummary => job !== undefined);
  }

  drainJobEvents(): ShellJobEvent[] { return this.notifications.splice(0); }

  /** Cached-credential auto-fill reached the pending operation's private channel
   * (spec v1.3 §5). Observation only: marks the job so snapshots explain the
   * wait; no secret crosses this boundary. */
  markCredentialAutofill(hostId: string, operationId: string): { terminalId: string; jobId: string } | undefined {
    for (const job of this.jobs.values())
      if (job.kind === 'foreground' && job.hostId === hostId && job.operationId === operationId && job.active) {
        job.credentialAutofilledAt = Date.now();
        return { terminalId: job.terminalId, jobId: job.jobId };
      }
    return undefined;
  }

  async acquire(input: { hostId: string; identity: ShellIdentity; label?: string; purpose?: string }):
    Promise<AcquireResult | ShellError> {
    this.deps.assertActive();
    const host = this.deps.hosts.find((candidate) => candidate.id === input.hostId);
    if (!host) return this.error('host-not-found', '主机不在本对话的授权范围内。');
    if (input.identity !== 'login') return this.error('identity-unavailable',
      'root 身份终端本轮暂不可用；请继续用 login 身份，需要 root 的操作走既有提权路径。');
    this.recycleIdle();
    const existing = [...this.terminals.values()].find((entry) => entry.hostId === host.id
      && this.alive(entry.terminalId) && this.deps.terminal.pendingOperation(entry.terminalId) === undefined
      && this.deps.terminal.isAgentOwner(entry.terminalId));
    let terminalId: string;
    let reused: boolean;
    if (existing) {
      terminalId = existing.terminalId;
      reused = true;
    } else {
      if (this.terminals.size >= TERMINAL_LIMIT_PER_TASK) return this.error('terminal-limit-reached',
        '本任务的 shell 终端数已达上限；请先 destroy 不再使用的终端。');
      terminalId = await this.deps.ensureTerminal(host.id);
      reused = this.terminals.has(terminalId);
    }
    if (!this.alive(terminalId)) return this.error('terminal-gone', '终端已关闭或代次已变化。');
    const registration: TerminalRegistration = this.terminals.get(terminalId) ?? {
      terminalId, hostId: host.id, identity: input.identity, lastActivityAt: Date.now()
    };
    if (input.label !== undefined) registration.label = input.label;
    if (input.purpose !== undefined) registration.purpose = input.purpose;
    registration.lastActivityAt = Date.now();
    this.terminals.set(terminalId, registration);
    return { status: 'acquired', terminalId, hostId: host.id, identity: registration.identity,
      ...(registration.label !== undefined ? { label: registration.label } : {}), reused };
  }

  async exec(input: { hostId?: string; terminalId?: string; command: string; cwd?: string;
    timeoutMs?: number; background?: boolean; label?: string }, toolCallId: string, gate: SafetyGate, signal?: AbortSignal):
    Promise<ExecResult> {
    this.deps.assertActive();
    const target = await this.resolveTerminal(input);
    if ('code' in target) return target;
    const { host, terminalId } = target;
    const timeoutMs = Math.max(1_000, input.timeoutMs ?? EXEC_DEFAULT_TIMEOUT_MS);
    if (this.deps.terminal.pendingOperation(terminalId) !== undefined)
      return this.error('terminal-busy', '该终端上已有命令在执行；请等它完成或另开终端。', terminalId);
    const operation: ProposedOperation = { id: randomUUID(), kind: 'command', command: input.command,
      delegationId: randomUUID(), toolCallId,
      ...(input.background === true ? { executionMode: 'background' as const } : {}),
      scope: this.deps.scope(host, terminalId, input.cwd) };
    return input.background === true
      ? this.execBackground(operation, input.command, host, terminalId, gate, signal)
      : this.execForeground(operation, input.command, host, terminalId, timeoutMs, gate, signal);
  }

  async snapshot(input: { jobId: string; lines?: number; fromLine?: number; raw?: boolean }, signal?: AbortSignal):
    Promise<SnapshotResult | ShellError> {
    this.deps.assertActive();
    signal?.throwIfAborted();
    const job = this.jobs.get(input.jobId);
    if (!job) return this.error('job-not-found', '作业不在本任务的登记范围内。');
    const lines = Math.min(Math.max(1, input.lines ?? SNAPSHOT_DEFAULT_LINES), SNAPSHOT_MAX_LINES);
    const fromLine = Math.max(0, input.fromLine ?? 0);
    if (job.kind === 'foreground') return this.snapshotForeground(job, lines, fromLine, input.raw === true);
    return this.snapshotBackground(job, lines, fromLine);
  }

  async send(input: { terminalId?: string; jobId?: string; text?: string; enter?: boolean; keys?: string[] }, signal?: AbortSignal):
    Promise<SendResult | ShellError> {
    this.deps.assertActive();
    signal?.throwIfAborted();
    const plan = planSendInput(input);
    if (!plan || (input.text === undefined && input.enter !== true && (input.keys ?? []).length === 0))
      return this.error('invalid-action', 'send 需要至少一种输入（text/enter/keys），且键名必须来自命名键表。');
    let jobId = input.jobId;
    if (jobId !== undefined) {
      const job = this.jobs.get(jobId);
      if (!job) return this.error('job-not-found', '作业不在本任务的登记范围内。');
      if (job.kind === 'background') return this.error('no-foreground-job', '后台作业不提供交互输入通道。');
      input.terminalId = job.terminalId;
    }
    const terminalId = input.terminalId;
    if (terminalId === undefined) return this.error('invalid-action', 'send 需要 terminalId 或 jobId。');
    const operationId = this.deps.terminal.pendingOperation(terminalId);
    if (operationId === undefined) return this.error('no-foreground-job',
      '该终端当前没有可交互的前台作业。', terminalId);
    if (jobId === undefined) {
      const job = [...this.jobs.values()].find((entry) => entry.kind === 'foreground'
        && entry.terminalId === terminalId && entry.operationId === operationId);
      jobId = job?.jobId;
    }
    // Credential guard (spec v1.3 §5): while a system credential window is armed
    // or the output ends with a credential prompt, AI input must never reach the
    // PTY — it could be consumed as the password being read.
    const tracked = [...this.jobs.values()].find((entry): entry is ForegroundShellJob =>
      entry.kind === 'foreground' && entry.terminalId === terminalId && entry.operationId === operationId);
    const windowOpen = this.listeners.get(terminalId)?.authWindowOpen === true
      || tracked?.active === true && tracked.authWindowOpen;
    if (windowOpen) return this.error('credential-pending', CREDENTIAL_WINDOW_NOTE, terminalId, tracked?.jobId ?? jobId);
    if (tracked !== undefined && tracked.active && tracked.credentialPromptId !== undefined)
      return this.error('credential-pending', CREDENTIAL_PROMPT_NOTE, terminalId, tracked.jobId);
    for (let index = 0; index < plan.writes.length; index++) {
      if (index > 0) await sleep(SEND_KEY_INTERVAL_MS, signal);
      signal?.throwIfAborted();
      if (!this.deps.terminal.confirmInput(terminalId, operationId, plan.writes[index] ?? '')) {
        return this.error('no-foreground-job', '目标前台作业已结束或已变化，输入未发送。', terminalId);
      }
    }
    return { status: 'sent', terminalId, ...(jobId !== undefined ? { jobId } : {}),
      bytes: plan.bytes, keyCount: plan.keyCount };
  }

  async wait(input: { jobIds?: string[]; match?: string; timeoutMs?: number }, signal?: AbortSignal):
    Promise<WaitResult | ShellError> {
    this.deps.assertActive();
    signal?.throwIfAborted();
    const jobIds = input.jobIds ?? [...this.jobs.keys()];
    for (const jobId of jobIds) if (!this.jobs.has(jobId)) return this.error('job-not-found', `作业 ${jobId} 不在本任务的登记范围内。`);
    const limit = Math.min(Math.max(1, input.timeoutMs ?? WAIT_MAX_MS), WAIT_MAX_MS);
    const startedAt = Date.now();
    for (;;) {
      const jobs = jobIds.map((jobId) => this.jobSummary(jobId)).filter((job): job is ShellJobSummary => job !== undefined);
      if (input.match !== undefined) {
        const matched = this.matchJob(jobIds, input.match);
        if (matched !== undefined) return { status: 'matched', jobs, waitedMs: Date.now() - startedAt, matchedJobId: matched };
      }
      if (jobs.every((job) => TERMINAL_JOB_STATUSES.includes(job.status)))
        return { status: 'all-finished', jobs, waitedMs: Date.now() - startedAt };
      if (Date.now() - startedAt >= limit) return { status: 'timeout', jobs, waitedMs: Date.now() - startedAt };
      await sleep(POLL_MS, signal);
      signal?.throwIfAborted();
    }
  }

  async kill(input: { jobId: string }, toolCallId: string, signal?: AbortSignal): Promise<KillResult | ShellError> {
    this.deps.assertActive();
    signal?.throwIfAborted();
    const job = this.jobs.get(input.jobId);
    if (!job) return this.error('job-not-found', '作业不在本任务的登记范围内。');
    if (job.kind === 'background') return this.killBackground(job, toolCallId, signal);
    const pending = this.deps.terminal.pendingOperation(job.terminalId);
    if (pending !== job.operationId) {
      if (TERMINAL_JOB_STATUSES.includes(job.status))
        return { status: 'kill-requested', jobId: job.jobId, signal: 'SIGINT', alive: false };
      return this.error('no-foreground-job', '该前台作业不再受此终端观察，无法投递停止信号。', job.terminalId, job.jobId);
    }
    if (job.killRequested)
      return { status: 'kill-requested', jobId: job.jobId, signal: 'SIGINT', alive: true, alreadyRequested: true };
    // Foreground jobs run without a PID, so processControl cannot bind; the
    // stop is the same reviewed-operation Ctrl+C delivery the stop button uses.
    if (!this.deps.terminal.interruptPending(job.terminalId, job.operationId))
      return this.error('no-foreground-job', '停止信号未能绑定到当前前台作业。', job.terminalId, job.jobId);
    job.killRequested = true;
    return { status: 'kill-requested', jobId: job.jobId, signal: 'SIGINT', alive: true };
  }

  destroy(input: { terminalId: string }): DestroyResult | ShellError {
    const registration = this.terminals.get(input.terminalId);
    if (!registration) return this.error('terminal-gone', '该终端不在 shell 登记范围内或已被回收。');
    if (!this.deps.terminal.isAgentOwner(input.terminalId))
      return this.error('terminal-gone', '该终端已由人工接管，AI 不能销毁人工使用的终端。', input.terminalId);
    const pending = this.deps.terminal.pendingOperation(input.terminalId);
    if (pending !== undefined) {
      const job = [...this.jobs.values()].find((entry): entry is ForegroundShellJob =>
        entry.kind === 'foreground' && entry.terminalId === input.terminalId && entry.operationId === pending);
      if (job && job.active) return this.error('terminal-busy',
        '终端上仍有前台作业在执行；请先 kill 或等它结束。', input.terminalId, job.jobId);
    }
    this.detachTerminal(input.terminalId);
    for (const job of this.jobs.values())
      if (job.kind === 'foreground' && job.terminalId === input.terminalId && job.active) {
        job.status = 'unknown';
        job.endedAt = Date.now();
      }
    if (this.alive(input.terminalId)) this.deps.terminal.close(input.terminalId);
    this.terminals.delete(input.terminalId);
    return { status: 'destroyed', terminalId: input.terminalId };
  }

  dispose(): void {
    for (const terminalId of [...this.listeners.keys()]) this.removeTerminalListener(terminalId);
    for (const job of this.jobs.values()) if (job.kind === 'foreground' && job.active) {
      job.status = 'unknown';
      job.endedAt = Date.now();
    }
    this.terminals.clear();
    this.notifications.length = 0;
  }

  private async execForeground(operation: ProposedOperation, command: string, host: RuntimeHost, terminalId: string,
    timeoutMs: number, gate: SafetyGate, signal?: AbortSignal): Promise<ExecResult> {
    const job = new ForegroundShellJob(operation.id, operation.id, host.id, terminalId, command);
    this.jobs.set(job.jobId, job);
    this.attachListener(terminalId, job.jobId);
    const controller = new AbortController();
    const forward = () => controller.abort();
    signal?.addEventListener('abort', forward, { once: true });
    const detachSignal = () => signal?.removeEventListener('abort', forward);
    const inFlight: Promise<{ feedback?: Feedback; failure?: unknown }> =
      this.deps.runOperation(gate, operation, controller.signal, host.label)
        .then((feedback) => { detachSignal(); return { feedback }; },
          (failure: unknown) => { detachSignal(); return { failure }; });
    for (;;) {
      const winner = await Promise.race([inFlight, sleep(POLL_MS / 2, signal).then(() => undefined)]);
      if (winner !== undefined) {
        if (winner.feedback !== undefined) return this.finalizeForeground(job, winner.feedback);
        // A thrown pipeline is not a shell-domain verdict; surface it unchanged.
        this.detachListener(terminalId, job.jobId);
        job.status = 'unknown';
        job.endedAt = Date.now();
        throw winner.failure;
      }
      const pending = this.deps.terminal.pendingOperation(terminalId);
      if (pending === operation.id) {
        job.dispatchedAt ??= Date.now();
        if (job.status === 'reviewing') job.status = 'running';
        const now = Date.now();
        const idleSince = Math.max(job.dispatchedAt, job.lastOutputAt > 0 ? job.lastOutputAt : job.dispatchedAt);
        if (now - idleSince >= INTERACTION_EARLY_EXIT_IDLE_MS || now - job.dispatchedAt >= timeoutMs) {
          // Detach the tool-call lifetime: the job keeps running and its
          // completion rides along as a job event on a later tool result.
          detachSignal();
          job.deliveredRunning = true;
          void inFlight.then((outcome) => {
            if (outcome.feedback !== undefined) this.finalizeForeground(job, outcome.feedback);
            else this.finishUnknown(job);
          });
          return { status: 'running', jobId: job.jobId, terminalId,
            ...(job.authWindowOpen ? { waitingForCredential: true } : {}),
            note: job.authWindowOpen ? CREDENTIAL_WINDOW_NOTE
              : '命令仍在执行，已转为后台观察。用 snapshot 查看输出，wait 等待完成，kill 请求停止。' };
        }
      }
    }
  }

  private finishUnknown(job: ForegroundShellJob): void {
    this.detachListener(job.terminalId, job.jobId);
    job.status = 'unknown';
    job.endedAt = Date.now();
    job.durationMs = job.endedAt - (job.dispatchedAt ?? job.startedAt);
    this.notifyLate(job, null);
  }

  private finalizeForeground(job: ForegroundShellJob, feedback: Feedback): ExecResult {
    this.detachListener(job.terminalId, job.jobId);
    job.endedAt = Date.now();
    job.durationMs = job.endedAt - (job.dispatchedAt ?? job.startedAt);
    const result = feedback.result;
    if (!result) {
      this.jobs.delete(job.jobId);
      return this.error('permission-denied', `操作未获批准或未执行${refusalSuffix(feedback)}；没有任何远端变更。${refusalGuidance(feedback)}`, job.terminalId);
    }
    if (result.requiresUserAction || result.failureKind === 'authentication-required') {
      job.status = 'failed';
      this.notifyLate(job, null);
      return this.error('credential-pending', '命令需要凭据或人工接管；请按界面提示处理。', job.terminalId, job.jobId);
    }
    if (result.failureKind === 'authentication-failed' || result.authentication === 'failed') {
      job.status = 'failed';
      this.notifyLate(job, null);
      return this.error('auth-failed', '远端认证失败。', job.terminalId, job.jobId);
    }
    if (result.exitCode === undefined) {
      job.status = 'unknown';
      this.notifyLate(job, null);
      return this.doneResult(job, null, feedback);
    }
    job.status = 'done';
    job.exitCode = result.exitCode;
    this.notifyLate(job, result.exitCode);
    return this.doneResult(job, result.exitCode, feedback);
  }

  private notifyLate(job: ForegroundShellJob, exitCode: number | null): void {
    if (!job.deliveredRunning) return;
    this.notifications.push({ jobId: job.jobId, event: 'finished', exitCode,
      durationMs: job.durationMs ?? 0 });
  }

  private doneResult(job: ForegroundShellJob, exitCode: number | null, feedback: Feedback): ExecDone {
    const raw = job.tail(OUTPUT_TAIL_BYTES) || (feedback.result?.stdoutTail ?? '');
    // Same rule as the operation feedback: after a succeeded private
    // authentication, sudo retry noise never reaches the model.
    const outputTail = feedback.result?.authentication === 'succeeded' ? stripSudoRetryNoise(raw) : raw;
    const done: ExecDone = { status: 'done', jobId: job.jobId, terminalId: job.terminalId,
      exitCode, durationMs: job.durationMs ?? 0, outputTail,
      outputLines: job.text().split('\n').length };
    return done;
  }

  private async execBackground(operation: ProposedOperation, command: string, host: RuntimeHost, terminalId: string,
    gate: SafetyGate, signal?: AbortSignal): Promise<ExecResult> {
    const feedback = await this.deps.background.withLifetime(signal, (lifetime) =>
      this.deps.runOperation(gate, operation, lifetime, host.label));
    const snapshot = executionJobOf(feedback.details) ?? executionJobOf(feedback.structuredContent);
    if (!snapshot) {
      if (!feedback.result) return this.error('permission-denied', `操作未获批准或未执行${refusalSuffix(feedback)}；后台作业未启动。${refusalGuidance(feedback)}`, terminalId);
      if (feedback.result.requiresUserAction || feedback.result.failureKind === 'authentication-required')
        return this.error('credential-pending', '后台命令需要凭据或人工接管；请按界面提示处理。', terminalId);
      return this.error('auth-failed', '后台作业未能启动。', terminalId);
    }
    const entry: BackgroundShellJob = { kind: 'background', jobId: snapshot.jobId, hostId: host.id,
      terminalId, command, startedAt: snapshot.startedAt ?? Date.now() };
    this.jobs.set(entry.jobId, entry);
    const status = backgroundJobStatus(snapshot);
    if (status !== 'running') {
      if (status === 'unknown') return { status: 'done', jobId: entry.jobId, terminalId,
        exitCode: null, durationMs: (snapshot.endedAt ?? Date.now()) - entry.startedAt,
        outputTail: '', outputLines: 0 };
      return { status: 'done', jobId: entry.jobId, terminalId, exitCode: snapshot.exitCode ?? null,
        durationMs: (snapshot.endedAt ?? Date.now()) - entry.startedAt, outputTail: '', outputLines: 0 };
    }
    const started: ExecStarted = { status: 'started', jobId: entry.jobId, terminalId,
      ...(snapshot.pid !== undefined ? { pid: snapshot.pid } : {}),
      note: '后台作业已确认启动（不代表业务成功）。用 snapshot 查看日志，wait 等待，kill 请求停止。' };
    return started;
  }

  private snapshotForeground(job: ForegroundShellJob, lines: number, fromLine: number, raw: boolean): SnapshotResult {
    // Credential state first (spec v1.3 §5): an open window or a live prompt
    // explains the silence better than the generic stall advisory.
    const waitingForCredential = job.active && (job.authWindowOpen || job.credentialPromptId !== undefined);
    const notes: string[] = [];
    if (waitingForCredential) notes.push(job.authWindowOpen ? CREDENTIAL_WINDOW_NOTE : CREDENTIAL_PROMPT_NOTE);
    if (job.active && job.credentialAutofilledAt !== undefined) notes.push(CREDENTIAL_AUTOFILL_NOTE);
    if (job.status === 'running') {
      const chars = job.text().length;
      job.stallCount = chars === job.lastSnapshotChars ? job.stallCount + 1 : 0;
      job.lastSnapshotChars = chars;
      if (!waitingForCredential
        && (job.stallCount >= SNAPSHOT_STALL_NOTE_COUNT || Date.now() - job.startedAt >= SNAPSHOT_NOTE_RUNNING_MS))
        notes.push(SNAPSHOT_STALL_NOTE);
    }
    const note = notes.length > 0 ? notes.join('\n') : undefined;
    const credentialFields = { ...(waitingForCredential ? { waitingForCredential: true as const } : {}),
      ...(note !== undefined ? { note } : {}) };
    if (job.screen !== undefined && !raw) {
      const frame = job.screen.render();
      const total = frame.lines.length;
      const slice = frame.lines.slice(fromLine, fromLine + lines);
      return { status: 'ok', jobId: job.jobId, jobStatus: job.status, lines: slice, fromLine,
        totalLines: total,
        truncated: fromLine + slice.length < total || job.ringTrimmed,
        raw, parseConfidence: frame.confidence, ...credentialFields };
    }
    const all = job.text().split('\n');
    const total = all.length;
    const slice = all.slice(fromLine, fromLine + lines);
    return { status: 'ok', jobId: job.jobId, jobStatus: job.status, lines: slice, fromLine,
      totalLines: total, truncated: job.ringTrimmed || fromLine + slice.length < total,
      raw, parseConfidence: 'full', ...credentialFields };
  }

  private async snapshotBackground(job: BackgroundShellJob, lines: number, fromLine: number):
    Promise<SnapshotResult | ShellError> {
    const snapshot = this.deps.background.get(job.jobId);
    if (!snapshot) return this.error('job-not-found', '后台作业记录已不可用。', undefined, job.jobId);
    const status = backgroundJobStatus(snapshot);
    let proc: ShellProcFacts | undefined;
    if (status === 'running' && snapshot.pid !== undefined && this.deps.probeExec)
      proc = await probeProcess((command) => this.deps.probeExec!(job.hostId, command), snapshot.pid);
    if (!this.deps.probeExec || snapshot.logPath === undefined || !validBackgroundLogPath(snapshot.logPath)) {
      const operation = this.deps.operations().find((entry) => entry.id === snapshot.operationId);
      const fallback = (operation?.outputTail ?? '').split('\n');
      return { status: 'ok', jobId: job.jobId, jobStatus: status, lines: fallback.slice(fromLine, fromLine + lines),
        fromLine, totalLines: fallback.length, truncated: fromLine + lines < fallback.length,
        raw: false, parseConfidence: 'full' };
    }
    const probe = await this.deps.probeExec(job.hostId,
      `wc -l < '${snapshot.logPath}'; echo ---; tail -n +${fromLine + 1} '${snapshot.logPath}' | head -n ${lines}`);
    const sections = probe.output.split(/^---$/mu);
    const totalLines = Number.parseInt((sections[0] ?? '').trim(), 10);
    const text = (sections[1] ?? '').replace(/\n$/u, '');
    const slice = text === '' ? [] : text.split('\n');
    const note = status === 'running' && Date.now() - job.startedAt >= SNAPSHOT_NOTE_RUNNING_MS ? SNAPSHOT_STALL_NOTE : undefined;
    return { status: 'ok', jobId: job.jobId, jobStatus: status, lines: slice, fromLine,
      totalLines: Number.isSafeInteger(totalLines) && totalLines >= 0 ? totalLines : slice.length,
      truncated: fromLine + slice.length < (Number.isSafeInteger(totalLines) ? totalLines : slice.length),
      raw: false, parseConfidence: 'full', ...(proc !== undefined ? { proc } : {}), ...(note ? { note } : {}) };
  }

  private async killBackground(job: BackgroundShellJob, toolCallId: string, signal?: AbortSignal):
    Promise<KillResult | ShellError> {
    const snapshot = this.deps.background.get(job.jobId);
    if (!snapshot) return this.error('job-not-found', '后台作业记录已不可用。', undefined, job.jobId);
    if (snapshot.stopRequestId || snapshot.exitObserved || snapshot.notStarted)
      return { status: 'kill-requested', jobId: job.jobId, signal: 'SIGINT',
        alive: !snapshot.exitObserved && !snapshot.notStarted, ...(snapshot.stopRequestId ? { alreadyRequested: true } : {}) };
    const host = this.deps.hosts.find((candidate) => candidate.id === job.hostId);
    if (!host || snapshot.status !== 'running' || !snapshot.pid || !this.deps.background.hasLease(snapshot.terminalId))
      return this.error('no-foreground-job', '后台作业当前不可控；请先核验状态，不要重发。', undefined, job.jobId);
    const target = this.deps.operations().find((entry) => entry.id === snapshot.operationId && entry.taskId === snapshot.taskId);
    if (!target?.commandSource?.cwd) return this.error('job-not-found', '后台作业的工作目录绑定不可用。', undefined, job.jobId);
    const scope = this.deps.scope(host, snapshot.terminalId, target.commandSource.cwd);
    if (scope.taskId !== snapshot.taskId || scope.hostId !== snapshot.hostId
      || scope.terminalGeneration !== snapshot.terminalGeneration)
      return this.error('terminal-gone', '后台作业的终端绑定已变化；请核验后处理。', snapshot.terminalId, job.jobId);
    const control = { kind: 'interrupt' as const, jobId: job.jobId, targetOperationId: snapshot.operationId,
      pid: snapshot.pid, processSequence: snapshot.processSequence, connectionId: snapshot.connectionId };
    const operation: ProposedOperation = { id: randomUUID(), kind: 'command',
      command: processControlReviewCommand(control), processControl: control,
      delegationId: randomUUID(), toolCallId, scope };
    const executor: OperationExecutor = { execute: async (reviewed, fingerprint, executionSignal, options) => {
      executionSignal?.throwIfAborted();
      if (reviewed.id !== operation.id || reviewed.kind !== 'command' || !reviewed.processControl
        || !options?.isAuthorized?.()) throw new Error('Stop operation authorization expired');
      if (this.deps.executor.canControlOperation?.(job.hostId, snapshot.operationId) !== true)
        throw new Error('主机存在其他运行或未知操作，不能绕过其写锁停止该作业；请先核验。');
      return this.deps.background.interrupt(reviewed,
        () => this.deps.terminal.interruptOperation(reviewed, fingerprint,
          () => !executionSignal?.aborted && options.isAuthorized!()));
    } };
    await this.deps.runOperation(this.deps.createGate(executor), operation, signal, host.label);
    return { status: 'kill-requested', jobId: job.jobId, signal: 'SIGINT', alive: true };
  }

  private matchJob(jobIds: string[], match: string): string | undefined {
    for (const jobId of jobIds) {
      const job = this.jobs.get(jobId);
      if (job && job.kind === 'foreground' && job.text().includes(match)) return jobId;
    }
    return undefined;
  }

  private jobSummary(jobId: string): ShellJobSummary | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    const label = this.terminals.get(job.terminalId)?.label;
    if (job.kind === 'foreground')
      return { jobId, terminalId: job.terminalId, hostId: job.hostId, command: job.command,
        background: false, status: job.status,
        ...(job.exitCode !== null ? { exitCode: job.exitCode } : {}),
        startedAt: job.startedAt, ...(job.durationMs !== undefined ? { durationMs: job.durationMs } : {}),
        ...(label !== undefined ? { label } : {}) };
    const snapshot = this.deps.background.get(jobId);
    const status = snapshot ? backgroundJobStatus(snapshot) : 'unknown';
    return { jobId, terminalId: job.terminalId, hostId: job.hostId, command: job.command,
      background: true, status,
      ...(snapshot?.exitCode !== undefined ? { exitCode: snapshot.exitCode } : {}),
      startedAt: job.startedAt,
      ...(snapshot?.endedAt !== undefined ? { durationMs: snapshot.endedAt - job.startedAt } : {}),
      ...(label !== undefined ? { label } : {}) };
  }

  private async resolveTerminal(input: { hostId?: string; terminalId?: string }):
    Promise<{ host: RuntimeHost; terminalId: string } | ShellError> {
    if (input.terminalId !== undefined) {
      const registration = this.terminals.get(input.terminalId);
      if (!registration) return this.error('terminal-gone', '该终端不在 shell 登记范围内；请先 acquire。');
      if (!this.alive(input.terminalId)) return this.error('terminal-gone', '终端已关闭或代次已变化。', input.terminalId);
      if (!this.deps.terminal.isAgentOwner(input.terminalId))
        return this.error('terminal-gone', '该终端已由人工接管，不再归 AI 使用；请用 hostId 另开终端。', input.terminalId);
      const host = this.deps.hosts.find((candidate) => candidate.id === registration.hostId);
      if (!host) return this.error('host-not-found', '主机不在本对话的授权范围内。', input.terminalId);
      registration.lastActivityAt = Date.now();
      return { host, terminalId: input.terminalId };
    }
    if (input.hostId === undefined) return this.error('invalid-action', 'exec 需要 hostId 或 terminalId。');
    const host = this.deps.hosts.find((candidate) => candidate.id === input.hostId);
    if (!host) return this.error('host-not-found', '主机不在本对话的授权范围内。');
    const existing = [...this.terminals.values()].find((entry) => entry.hostId === host.id
      && this.alive(entry.terminalId) && this.deps.terminal.pendingOperation(entry.terminalId) === undefined
      && this.deps.terminal.isAgentOwner(entry.terminalId));
    if (existing) {
      existing.lastActivityAt = Date.now();
      return { host, terminalId: existing.terminalId };
    }
    if (this.terminals.size >= TERMINAL_LIMIT_PER_TASK)
      return this.error('terminal-limit-reached', '本任务的 shell 终端数已达上限；请先 destroy 不再使用的终端。');
    const terminalId = await this.deps.ensureTerminal(host.id);
    if (!this.alive(terminalId)) return this.error('terminal-gone', '终端已关闭或代次已变化。', terminalId);
    const registration = this.terminals.get(terminalId)
      ?? { terminalId, hostId: host.id, identity: 'login' as const, lastActivityAt: Date.now() };
    registration.lastActivityAt = Date.now();
    this.terminals.set(terminalId, registration);
    return { host, terminalId };
  }

  private alive(terminalId: string): boolean { return this.deps.terminal.currentGeneration(terminalId) >= 0; }

  private runningJobOf(terminalId: string): string | undefined {
    for (const job of this.jobs.values())
      if (job.terminalId === terminalId && job.kind === 'foreground' && job.active) return job.jobId;
    return undefined;
  }

  private recycleIdle(): void {
    const now = Date.now();
    for (const [terminalId, registration] of this.terminals) {
      if (now - registration.lastActivityAt < IDLE_RECYCLE_MS) continue;
      // A human-owned terminal is not the AI's to recycle or close.
      if (!this.deps.terminal.isAgentOwner(terminalId)) continue;
      if (this.deps.terminal.pendingOperation(terminalId) !== undefined || this.runningJobOf(terminalId)) continue;
      this.detachTerminal(terminalId);
      for (const job of this.jobs.values())
        if (job.kind === 'foreground' && job.terminalId === terminalId && job.active) {
          job.status = 'unknown';
          job.endedAt = now;
        }
      if (this.alive(terminalId)) this.deps.terminal.close(terminalId);
      this.terminals.delete(terminalId);
    }
  }

  private attachListener(terminalId: string, jobId: string): void {
    let entry = this.listeners.get(terminalId);
    if (!entry) {
      const unsubscribe = this.deps.terminal.subscribeData(terminalId, (data) => this.onData(terminalId, data));
      entry = { unsubscribe, refs: new Set(), authWindowOpen: false };
      try {
        // Observation only (spec v1.3 §5): the shell runtime never answers a
        // credential window; the pending operation's channel keeps answer authority.
        entry.authUnsubscribe = this.deps.terminal.subscribeAuthentication(terminalId,
          (challenge) => this.onAuthentication(terminalId, challenge));
      } catch { /* A terminal without a live authentication channel stays data-only. */ }
      this.listeners.set(terminalId, entry);
    }
    entry.refs.add(jobId);
  }

  private detachListener(terminalId: string, jobId: string): void {
    const entry = this.listeners.get(terminalId);
    if (!entry) return;
    entry.refs.delete(jobId);
    if (entry.refs.size === 0) this.removeTerminalListener(terminalId);
  }

  private detachTerminal(terminalId: string): void {
    this.removeTerminalListener(terminalId);
  }

  private removeTerminalListener(terminalId: string): void {
    const entry = this.listeners.get(terminalId);
    if (!entry) return;
    entry.unsubscribe();
    entry.authUnsubscribe?.();
    this.listeners.delete(terminalId);
  }

  private onData(terminalId: string, data: string): void {
    const pending = this.deps.terminal.pendingOperation(terminalId);
    if (pending === undefined) return;
    for (const job of this.jobs.values())
      if (job.kind === 'foreground' && job.terminalId === terminalId && job.operationId === pending && job.active) {
        job.push(data);
        // Live-prompt detection (spec v1.3 §5): only the pattern id is kept,
        // never prompt bytes, so send can be refused while a credential is asked.
        if (job.credentialPromptId === undefined) {
          const promptId = matchCredentialPrompt(job.text());
          if (promptId !== undefined) job.credentialPromptId = promptId;
        }
      }
  }

  /** Terminal-level credential-window observation: sets the send refusal flag
   * even for operations this runtime does not track (defense in depth). */
  private onAuthentication(terminalId: string, challenge: { id: string; prompt?: string }): void {
    const open = challenge.prompt !== undefined;
    const entry = this.listeners.get(terminalId);
    if (entry) entry.authWindowOpen = open;
    const pending = this.deps.terminal.pendingOperation(terminalId);
    if (pending === undefined) return;
    for (const job of this.jobs.values())
      if (job.kind === 'foreground' && job.terminalId === terminalId && job.operationId === pending && job.active)
        job.authWindowOpen = open;
  }

  private error(code: ShellError['code'], message: string, terminalId?: string, jobId?: string): ShellError {
    const terminals = terminalId === undefined ? undefined : this.terminalsSummary();
    return { status: 'failed', code, message, ...(terminalId !== undefined ? { terminalId } : {}),
      ...(jobId !== undefined ? { jobId } : {}), ...(terminals !== undefined ? { terminals } : {}) };
  }
}
