import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ReserveModelAttempt } from '@cloudhelm/adapters';
import { createLocalAgentSession, subagentArtifactsDirectory, subagentMirrorText,
  type LocalAgentAction, type LocalAgentSession, type LocalAgentTurnResult } from '@cloudhelm/adapters';
import { ActionRecorder } from '@cloudhelm/application';
import type { DiagnosticEvent, SessionProfile, SubagentResourceSnapshot } from '@cloudhelm/core';
import type { AppEvent, DelegateStatusResult, DelegateWaitResult, LocalScope, SubagentActionEvent,
  SubagentAgentKind, SubagentAgentRecord, SubagentAgentStatus, SubagentAnswerPayload, SubagentReceipt } from '@cloudhelm/contracts';
import { hasJournalCredentials } from './journal-secrets.js';
import { createProposeSkillTool, SUBAGENT_SKILL_PROPOSAL_DESCRIPTION } from './propose-skill-tool.js';
import { createSubagentAskMainTool, type SubagentAskOutcome, type SubagentAskRequest } from './subagent-ask-main-tool.js';
import { createSubagentHandoffTool } from './subagent-handoff-tool.js';
import { createSubagentPushTool, type SubagentPushChannel } from './subagent-push-tool.js';
import { buildSubagentSystemPrompt } from './subagent-prompt.js';
import { createJsonlSink, type JobEventNotification } from './tool-action-hook.js';

export const LOCAL_AGENT_MAX_ACTIVE = 2;
export const LOCAL_AGENT_IDLE_RECYCLE_MS = 10 * 60_000;
export const LOCAL_AGENT_ASK_TIMEOUT_MS = 10 * 60_000;
export const LOCAL_AGENT_ASK_TIMEOUT_MAX_MS = 30 * 60_000;
export const LOCAL_AGENT_RECENT_ACTIONS_MAX = 20;
export const LOCAL_AGENT_BRIEFING_MAX = 8000;
export const LOCAL_AGENT_MESSAGE_MAX = 8000;
/** Recycle re-arm while the parent turn is still active. */
const RECYCLE_DEFER_MS = 60_000;
const ASK_TIMEOUT_MIN_MS = 1000;

type TerminalSubagentStatus = 'done' | 'failed' | 'recycled' | 'killed' | 'interrupted';

const TERMINAL_STATUSES: readonly SubagentAgentStatus[] = ['done', 'failed', 'recycled', 'killed', 'interrupted'];
const LIVE_STATUSES: readonly SubagentAgentStatus[] = ['running', 'needs_input', 'idle'];
const TERMINAL_LABEL: Record<TerminalSubagentStatus, string> =
  { done: '完成', failed: '失败', recycled: '回收', killed: '终止', interrupted: '中断' };

function isTerminal(status: SubagentAgentStatus): status is TerminalSubagentStatus {
  return TERMINAL_STATUSES.includes(status);
}

function isLiveStatus(status: SubagentAgentStatus): boolean {
  return LIVE_STATUSES.includes(status);
}

/** Task-level inactivity (paused/blocked) surfaced by the delegate tools as a
 * thrown error instead of a model-facing tool failure. */
export class SubagentTaskInactiveError extends Error {}

export interface LocalAgentManagerConfig {
  taskId: string;
  /** Absolute session storage root; without it spawn refuses. */
  storageDirectory(): string | undefined;
  profile(): SessionProfile;
  reserve: ReserveModelAttempt;
  assertTaskActive(): void;
  hostExists(hostId: string): boolean;
  localScopes(): readonly LocalScope[];
  /** Task download directory injected into the subagent prompt as read-only input. */
  downloadDirectory(): string | undefined;
  /** Enabled MCP servers and published skills captured at spawn (v1.5 P8). */
  resources(): SubagentResourceSnapshot;
  event(event: AppEvent): void;
  parentTurnActive(): boolean;
  /** Diagnostic sink for the per-agent action recorder; absent drops sink errors silently. */
  diagnostic?: (event: DiagnosticEvent) => void;
  /** Remote push channel; absent disables push_artifact entirely. */
  push?: SubagentPushChannel;
  maxActive?: number;
  idleRecycleMs?: number;
  askTimeoutMs?: number;
  now?(): number;
}

interface AgentEntry {
  record: SubagentAgentRecord;
  recentActions: SubagentActionEvent[];
  waiters: Set<() => void>;
  /** Per-agent replay journal (subagents/{agentId}/actions.jsonl); parallel to
   * the main agent's actions.jsonl, one line per mirrored action. */
  actionRecorder?: ActionRecorder;
  /** Runtime-only push-denial accounting per resolved artifact path. */
  pushDenied: Map<string, number>;
  /** I9 observability counters, maintained on every mirrored action. */
  usage: { builtinActions: number; pushActions: number; askActions: number;
    firstBuiltinTool?: string; firstBuiltinError?: boolean; stamped?: boolean };
  ask?: { resolve(outcome: SubagentAskOutcome): void; timer: NodeJS.Timeout };
  askResolution?: 'answered' | 'timeout';
  recycleTimer?: NodeJS.Timeout;
  dead?: boolean;
  session?: LocalAgentSession;
}

/** Ledger and lifecycle owner for the task's local subagents. The backend
 * ledger is the single adjudication authority: delegate_wait/status read here,
 * never from the renderer. */
export class LocalAgentManager {
  private readonly entries = new Map<string, AgentEntry>();
  private readonly jobEvents: JobEventNotification[] = [];

  constructor(private readonly config: LocalAgentManagerConfig) {}

  canSpawn(): boolean {
    return this.config.storageDirectory() !== undefined && this.activeCount() < this.maxActive;
  }

  records(): SubagentAgentRecord[] {
    return [...this.entries.values()].map((entry) => this.cloneRecord(entry.record));
  }

  drainJobEvents(): JobEventNotification[] {
    return this.jobEvents.splice(0);
  }

  spawn(input: { briefing: string; targetHostId?: string; kind?: SubagentAgentKind }): { agentId: string } {
    const briefing = input.briefing.trim();
    if (!briefing) throw new Error('子代理简报不能为空');
    if (briefing.length > LOCAL_AGENT_BRIEFING_MAX) throw new Error(`子代理简报超过 ${LOCAL_AGENT_BRIEFING_MAX} 字符上限`);
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(briefing) || hasJournalCredentials(briefing)) {
      throw new Error('子代理简报无效或包含敏感信息');
    }
    const targetHostId = input.targetHostId?.trim() ?? '';
    if (targetHostId && !this.config.hostExists(targetHostId)) throw new Error('目标主机不在本对话内');
    const storageDirectory = this.config.storageDirectory();
    if (!storageDirectory) throw new Error('任务未启用本地存储，无法创建子代理');
    if (this.activeCount() >= this.maxActive) throw new Error(`活跃子代理已达上限（${this.maxActive}）`);
    const agentId = `sa-${randomUUID()}`;
    const record: SubagentAgentRecord = { agentId, taskId: this.config.taskId, briefing, targetHostId,
      kind: input.kind ?? 'prepare', status: 'running', createdAt: this.now() };
    const entry: AgentEntry = { record, recentActions: [], waiters: new Set(), pushDenied: new Map(),
      usage: { builtinActions: 0, pushActions: 0, askActions: 0 } };
    this.entries.set(agentId, entry);
    this.persist(entry);
    void this.launch(entry, storageDirectory, briefing);
    return { agentId };
  }

  async send(agentId: string, message: string): Promise<'answered' | 'running'> {
    const entry = this.entry(agentId);
    const text = message.trim();
    if (!text) throw new Error('子代理消息不能为空');
    if (text.length > LOCAL_AGENT_MESSAGE_MAX) throw new Error(`子代理消息超过 ${LOCAL_AGENT_MESSAGE_MAX} 字符上限`);
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text) || hasJournalCredentials(text)) {
      throw new Error('子代理消息无效或包含敏感信息');
    }
    const record = entry.record;
    if (record.pendingQuestion && entry.ask) {
      this.deliverAnswer(entry, text);
      return 'answered';
    }
    if (record.pendingQuestion) throw new Error('挂起的提问已不可达（对话可能已重启），请稍后重试');
    if (this.isTerminalStatus(record.status)) throw new Error(`子代理已${TERMINAL_LABEL[record.status]}，不接受新指令`);
    if (record.status === 'running') {
      if (entry.askResolution === 'answered') throw new Error('问题已被回答，子代理正在处理，请等待其回合结束');
      if (entry.askResolution === 'timeout') throw new Error('问题已超时自决，子代理正在处理，请等待其回合结束');
      throw new Error('子代理回合仍在进行，不接受新指令');
    }
    // idle → resume a settled turn
    this.assertActive(entry);
    this.clearRecycle(entry);
    record.status = 'running';
    this.persist(entry);
    this.notify(entry);
    const session = entry.session;
    if (!session) {
      this.settleFailure(entry, '子代理会话不可用');
      return 'running';
    }
    void session.send(text).catch((error: unknown) => {
      if (!this.isTerminalStatus(entry.record.status)) {
        this.settleFailure(entry, error instanceof Error ? error.message : String(error));
      }
    });
    return 'running';
  }

  kill(agentId: string): void {
    const entry = this.entry(agentId);
    if (this.isTerminalStatus(entry.record.status)) return;
    entry.dead = true;
    this.clearRecycle(entry);
    this.resolveAsk(entry, { status: 'aborted' });
    entry.record.status = 'killed';
    entry.record.finishedAt = this.now();
    this.stampUsage(entry);
    this.persist(entry);
    this.notify(entry);
    this.deferredTeardown(entry);
  }

  async wait(agentId: string, timeoutMs: number, signal?: AbortSignal): Promise<DelegateWaitResult> {
    const entry = this.entry(agentId);
    const startedAt = this.now();
    const deadline = startedAt + Math.max(0, timeoutMs);
    for (;;) {
      const settled = this.waitSnapshot(entry);
      if (settled) return settled;
      const remaining = deadline - this.now();
      if (remaining <= 0 || signal?.aborted) return this.runningSummary(entry, startedAt);
      await this.waitForChange(entry, remaining, signal);
    }
  }

  status(agentId: string): DelegateStatusResult {
    const entry = this.entry(agentId);
    const record = entry.record;
    return {
      status: record.status,
      recentActions: entry.recentActions.map((action) => ({ ...action })),
      ...(record.receipt ? { receipt: this.cloneReceipt(record.receipt) } : {}),
      ...(record.pendingQuestion ? { pendingQuestion: { ...record.pendingQuestion,
        ...(record.pendingQuestion.options ? { options: [...record.pendingQuestion.options] } : {}) } } : {})
    };
  }

  /** User adjudication from the needs_input card; never routed through the
   * main agent model. */
  answer(payload: SubagentAnswerPayload): 'answered' {
    const entry = this.entry(payload.agentId);
    const answer = payload.answer.trim();
    if (!answer) throw new Error('回答不能为空');
    if (answer.length > LOCAL_AGENT_MESSAGE_MAX) throw new Error(`回答超过 ${LOCAL_AGENT_MESSAGE_MAX} 字符上限`);
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(answer) || hasJournalCredentials(answer)) {
      throw new Error('回答无效或包含敏感信息');
    }
    const record = entry.record;
    if (record.pendingQuestion && entry.ask) {
      this.deliverAnswer(entry, answer);
      return 'answered';
    }
    if (this.isTerminalStatus(record.status)) throw new Error(`子代理已${TERMINAL_LABEL[record.status]}，无需回答`);
    if (entry.askResolution === 'answered') throw new Error('该提问已被回答');
    if (entry.askResolution === 'timeout') throw new Error('提问已超时自决，无需回答');
    if (record.pendingQuestion) throw new Error('挂起的提问已不可达（对话可能已重启）');
    throw new Error('当前没有待回答的提问');
  }

  commitReceipt(agentId: string, receipt: SubagentReceipt): { accepted: boolean; reason?: string } {
    const entry = this.entry(agentId);
    if (entry.dead || this.isTerminalStatus(entry.record.status)) {
      return { accepted: false, reason: '子代理已终止，收据不再受理' };
    }
    entry.record.receipt = this.cloneReceipt(receipt);
    entry.record.status = 'done';
    entry.record.finishedAt = this.now();
    this.stampUsage(entry);
    this.jobEvents.push({ agentId, event: 'subagent finished' });
    this.persist(entry);
    this.notify(entry);
    return { accepted: true };
  }

  /** Rebuilds the ledger from persisted records after a worker restart: live
   * states become interrupted (their sessions are gone), terminal states are
   * kept verbatim. */
  restore(records: readonly SubagentAgentRecord[]): void {
    if (this.entries.size) throw new Error('子代理台账非空，不能恢复');
    for (const record of records) {
      if (record.taskId !== this.config.taskId) continue;
      const wasLive = isLiveStatus(record.status);
      const status: SubagentAgentStatus = wasLive ? 'interrupted' : record.status;
      const restored: SubagentAgentRecord = { ...record, status, ...(wasLive ? { finishedAt: this.now() } : {}) };
      const entry: AgentEntry = { record: restored, recentActions: [], waiters: new Set(), pushDenied: new Map(),
        usage: { builtinActions: 0, pushActions: 0, askActions: 0 },
        ...(status !== 'done' ? { dead: true } : {}) };
      this.entries.set(restored.agentId, entry);
    }
  }

  /** All non-terminal agents become interrupted; sessions are torn down. */
  shutdown(): void {
    for (const entry of this.entries.values()) {
      if (this.isTerminalStatus(entry.record.status)) continue;
      entry.dead = true;
      this.clearRecycle(entry);
      this.resolveAsk(entry, { status: 'aborted' });
      entry.record.status = 'interrupted';
      entry.record.finishedAt = this.now();
      this.stampUsage(entry);
      this.persist(entry);
      this.notify(entry);
      this.deferredTeardown(entry);
    }
  }

  private get maxActive(): number {
    return this.config.maxActive ?? LOCAL_AGENT_MAX_ACTIVE;
  }

  private activeCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (isLiveStatus(entry.record.status)) count++;
    return count;
  }

  private async launch(entry: AgentEntry, storageDirectory: string, briefing: string): Promise<void> {
    const agentId = entry.record.agentId;
    const directory = join(storageDirectory.replace(/[\\/]+$/u, ''), 'subagents', agentId);
    // Parallel replay journal: one actions.jsonl per subagent next to the main
    // agent's, written through the same record-only funnel (W6).
    entry.actionRecorder = new ActionRecorder(
      createJsonlSink(join(directory, 'actions.jsonl'),
        (error) => this.config.diagnostic?.({ event: 'subagent-action-recorder.sink-failed', level: 'error', error: String(error) })),
      (error) => this.config.diagnostic?.({ event: 'subagent-action-recorder.failed', level: 'error', error: String(error) }));
    // push_artifact exists only when the spawn bound a target host and the
    // assembly provided the remote push channel; the model can never pick a host.
    const pushTool = this.config.push && entry.record.targetHostId
      ? createSubagentPushTool(this.config.push, {
        agentId, taskId: this.config.taskId, targetHostId: entry.record.targetHostId,
        artifactsDirectory: subagentArtifactsDirectory(directory),
        noteDenied: (artifactPath) => { entry.pushDenied.set(artifactPath, (entry.pushDenied.get(artifactPath) ?? 0) + 1); },
        deniedCount: (artifactPath) => entry.pushDenied.get(artifactPath) ?? 0,
        action: (text, isError, durationMs) => this.recordAction(entry, { agentId, taskId: this.config.taskId, kind: 'push',
          text: subagentMirrorText(text), tool: 'push_artifact',
          ...(isError !== undefined ? { isError } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}), createdAt: this.now() })
      })
      : undefined;
    let session: LocalAgentSession;
    try {
      session = await createLocalAgentSession({
        agentId, taskId: this.config.taskId, directory,
        systemPrompt: buildSubagentSystemPrompt({ taskId: this.config.taskId, agentId, kind: entry.record.kind,
          ...(entry.record.targetHostId ? { targetHostId: entry.record.targetHostId } : {}),
          agentDirectory: directory, localScopes: this.config.localScopes(),
          ...(this.config.downloadDirectory() ? { downloadDirectory: this.config.downloadDirectory() } : {}) }),
        profile: this.config.profile(),
        tools: [createSubagentHandoffTool((receipt) => this.commitReceipt(agentId, receipt)),
          createSubagentAskMainTool((request) => this.askMain(agentId, request)),
          // v1.5 self-improvement loop: a distilled procedure enters the same
          // human-reviewed draft pipeline (skill-draft-proposed → 审核 → 发布)
          // the main agent uses; published skills reach future subagents via
          // the P8 resource injection.
          createProposeSkillTool(() => this.assertActive(entry), (draft) =>
            this.config.event({ type: 'skill-draft-proposed', taskId: this.config.taskId, draft, origin: `subagent:${agentId}` }),
          SUBAGENT_SKILL_PROPOSAL_DESCRIPTION),
          ...(pushTool ? [pushTool] : [])],
        reserve: this.config.reserve,
        resources: this.config.resources(),
        assertActive: () => this.assertActive(entry),
        event: (action) => this.recordAction(entry, action),
        turnSettled: (result) => this.turnSettled(entry, result)
      });
    } catch (error) {
      this.settleFailure(entry, `子代理会话创建失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (entry.dead || this.isTerminalStatus(entry.record.status)) {
      session.dispose();
      return;
    }
    entry.session = session;
    try {
      await session.send(briefing);
    } catch (error) {
      if (!this.isTerminalStatus(entry.record.status)) {
        this.settleFailure(entry, error instanceof Error ? error.message : String(error));
      }
    }
  }

  private async askMain(agentId: string, request: SubagentAskRequest): Promise<SubagentAskOutcome> {
    const entry = this.entry(agentId);
    const timeoutMs = Math.max(ASK_TIMEOUT_MIN_MS, Math.min(LOCAL_AGENT_ASK_TIMEOUT_MAX_MS,
      request.timeoutMs ?? this.config.askTimeoutMs ?? LOCAL_AGENT_ASK_TIMEOUT_MS));
    return await new Promise<SubagentAskOutcome>((resolve) => {
      const timer = setTimeout(() => {
        entry.ask = undefined;
        entry.askResolution = 'timeout';
        entry.record.pendingQuestion = undefined;
        entry.record.status = 'running';
        this.persist(entry);
        this.notify(entry);
        resolve({ status: 'timeout' });
      }, timeoutMs);
      entry.ask = { resolve, timer };
      entry.askResolution = undefined;
      entry.record.pendingQuestion = { question: request.question,
        ...(request.options ? { options: [...request.options] } : {}), askedAt: this.now() };
      entry.record.status = 'needs_input';
      this.persist(entry);
      this.notify(entry);
      this.jobEvents.push({ agentId, event: 'subagent needs input' });
      this.recordAction(entry, { agentId, taskId: this.config.taskId, kind: 'request',
        text: subagentMirrorText(request.question), tool: 'ask_main', createdAt: this.now() });
    });
  }

  /** Delivers an answer to the live ask and moves the agent back to running.
   * An explicit answer also re-opens the push channel: denial accounting for
   * this agent resets so the subagent may propose again after ask_main. */
  private deliverAnswer(entry: AgentEntry, answer: string): void {
    const ask = entry.ask;
    if (!ask) return;
    clearTimeout(ask.timer);
    entry.ask = undefined;
    entry.askResolution = 'answered';
    entry.pushDenied.clear();
    entry.record.pendingQuestion = undefined;
    entry.record.status = 'running';
    this.recordAction(entry, { agentId: entry.record.agentId, taskId: this.config.taskId, kind: 'request',
      text: subagentMirrorText(`ask_main 回答：${answer}`), tool: 'ask_main', createdAt: this.now() });
    this.persist(entry);
    this.notify(entry);
    ask.resolve({ status: 'answered', answer });
  }

  private resolveAsk(entry: AgentEntry, outcome: SubagentAskOutcome): void {
    const ask = entry.ask;
    if (!ask) return;
    clearTimeout(ask.timer);
    entry.ask = undefined;
    ask.resolve(outcome);
  }

  private turnSettled(entry: AgentEntry, result: LocalAgentTurnResult): void {
    if (this.isTerminalStatus(entry.record.status)) return;
    if (result.stopReason === 'stop' || result.stopReason === 'toolUse') {
      this.clearRecycle(entry);
      entry.record.status = 'idle';
      this.armRecycle(entry);
      this.persist(entry);
      this.notify(entry);
      return;
    }
    this.settleFailure(entry, result.errorMessage ?? `子代理回合异常结束（${result.stopReason}）`);
  }

  private settleFailure(entry: AgentEntry, message: string): void {
    entry.dead = true;
    this.clearRecycle(entry);
    this.resolveAsk(entry, { status: 'aborted' });
    entry.record.status = 'failed';
    entry.record.finishedAt = this.now();
    entry.record.error = subagentMirrorText(message);
    this.stampUsage(entry);
    this.persist(entry);
    this.notify(entry);
    this.deferredTeardown(entry);
  }

  /** abort first, dispose only after the abort promise settles: disposing
   * inside an active event stack crashes Pi. */
  private deferredTeardown(entry: AgentEntry): void {
    const session = entry.session;
    if (!session) return;
    void (async () => {
      try { await session.abort(); } catch { /* already closed */ }
      session.dispose();
    })();
  }

  private armRecycle(entry: AgentEntry): void {
    this.clearRecycle(entry);
    this.scheduleRecycle(entry, this.config.idleRecycleMs ?? LOCAL_AGENT_IDLE_RECYCLE_MS);
  }

  private scheduleRecycle(entry: AgentEntry, delayMs: number): void {
    entry.recycleTimer = setTimeout(() => {
      entry.recycleTimer = undefined;
      if (this.isTerminalStatus(entry.record.status)) return;
      if (this.config.parentTurnActive()) {
        this.scheduleRecycle(entry, Math.min(RECYCLE_DEFER_MS, this.config.idleRecycleMs ?? LOCAL_AGENT_IDLE_RECYCLE_MS));
        return;
      }
      const session = entry.session;
      entry.session = undefined;
      entry.record.status = 'recycled';
      entry.record.finishedAt = this.now();
      this.stampUsage(entry);
      this.persist(entry);
      this.notify(entry);
      session?.dispose();
    }, delayMs);
  }

  private clearRecycle(entry: AgentEntry): void {
    if (entry.recycleTimer) {
      clearTimeout(entry.recycleTimer);
      entry.recycleTimer = undefined;
    }
  }

  private waitSnapshot(entry: AgentEntry): DelegateWaitResult | undefined {
    const record = entry.record;
    if (record.receipt) return { status: 'done', receipt: this.cloneReceipt(record.receipt) };
    if (record.pendingQuestion && entry.ask) {
      return { status: 'needs_input', question: record.pendingQuestion.question,
        ...(record.pendingQuestion.options ? { options: [...record.pendingQuestion.options] } : {}) };
    }
    switch (record.status) {
      case 'idle': return { status: 'idle' };
      case 'failed': return { status: 'failed', ...(record.error ? { error: record.error } : {}) };
      case 'recycled': return { status: 'recycled' };
      case 'killed': return { status: 'killed' };
      case 'interrupted': return { status: 'interrupted' };
      default: return undefined;
    }
  }

  private runningSummary(entry: AgentEntry, startedAt: number): DelegateWaitResult {
    const latest = entry.recentActions.at(-1);
    return { status: 'running', elapsedMs: this.now() - startedAt,
      ...(latest ? { latestAction: { ...latest } } : {}) };
  }

  private waitForChange(entry: AgentEntry, remaining: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const settle = (): void => {
        clearTimeout(timer);
        entry.waiters.delete(waiter);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const waiter = settle;
      const onAbort = settle;
      const timer = setTimeout(settle, remaining);
      entry.waiters.add(waiter);
      signal?.addEventListener('abort', onAbort);
    });
  }

  private recordAction(entry: AgentEntry, action: LocalAgentAction): void {
    // I9 observability: only settled executions feed the spawn classification;
    // 'start' mirrors still stream for the running summary.
    if (action.phase !== 'start') {
      if (action.kind === 'push') entry.usage.pushActions += 1;
      else if (action.kind === 'request') entry.usage.askActions += 1;
      else {
        entry.usage.builtinActions += 1;
        if (entry.usage.builtinActions === 1) {
          entry.usage.firstBuiltinTool = action.tool;
          entry.usage.firstBuiltinError = action.isError === true;
        }
      }
    }
    const event: SubagentActionEvent = { agentId: action.agentId, taskId: action.taskId, kind: action.kind,
      text: action.text, ...(action.tool !== undefined ? { tool: action.tool } : {}),
      ...(action.phase !== undefined ? { phase: action.phase } : {}),
      ...(action.isError !== undefined ? { isError: action.isError } : {}),
      ...(action.durationMs !== undefined ? { durationMs: action.durationMs } : {}), createdAt: action.createdAt };
    entry.recentActions.push(event);
    if (entry.recentActions.length > LOCAL_AGENT_RECENT_ACTIONS_MAX) entry.recentActions.shift();
    // W6: every mirrored action also lands in this agent's own replay journal;
    // sink failures are diagnostic-only and never affect the action.
    entry.actionRecorder?.record({
      taskId: action.taskId, action: 'subagent.action',
      label: action.tool ?? action.kind,
      params: { agentId: event.agentId, kind: event.kind, ...(event.tool !== undefined ? { tool: event.tool } : {}),
        ...(event.phase !== undefined ? { phase: event.phase } : {}), text: event.text,
        ...(event.isError !== undefined ? { isError: event.isError } : {}) },
      outcome: { status: event.phase === 'start' ? 'start' : event.isError === true ? 'error' : 'ok' },
      durationMs: event.durationMs ?? 0
    });
    this.config.event({ type: 'subagent-action', taskId: this.config.taskId, value: { ...event } });
  }

  /** I9 observability stamp: freeze the spawn's action classification into
   * the durable record exactly once, at its terminal transition. The 纯单步
   * read/list 占比 is then computable from the persisted ledger. */
  private stampUsage(entry: AgentEntry): void {
    if (entry.usage.stamped) return;
    entry.usage.stamped = true;
    const usage = entry.usage;
    entry.record.usage = { builtinActions: usage.builtinActions, pushActions: usage.pushActions,
      askActions: usage.askActions,
      singleReadLookup: usage.builtinActions === 1 && usage.pushActions === 0 && usage.askActions === 0
        && (usage.firstBuiltinTool === 'read' || usage.firstBuiltinTool === 'ls')
        && usage.firstBuiltinError !== true };
  }

  private persist(entry: AgentEntry): void {
    this.config.event({ type: 'subagent-agent', taskId: this.config.taskId, value: this.cloneRecord(entry.record) });
  }

  private notify(entry: AgentEntry): void {
    if (!entry.waiters.size) return;
    const waiters = [...entry.waiters];
    entry.waiters.clear();
    for (const waiter of waiters) waiter();
  }

  private assertActive(entry: AgentEntry): void {
    if (entry.dead) throw new Error('子代理已被终止');
    try {
      this.config.assertTaskActive();
    } catch (error) {
      throw new SubagentTaskInactiveError(error instanceof Error ? error.message : String(error));
    }
  }

  private isTerminalStatus(status: SubagentAgentStatus): status is TerminalSubagentStatus {
    return isTerminal(status);
  }

  private entry(agentId: string): AgentEntry {
    const entry = this.entries.get(agentId);
    if (!entry) throw new Error('子代理不存在');
    return entry;
  }

  private now(): number {
    return this.config.now?.() ?? Date.now();
  }

  private cloneRecord(record: SubagentAgentRecord): SubagentAgentRecord {
    return { ...record,
      ...(record.receipt ? { receipt: this.cloneReceipt(record.receipt) } : {}),
      ...(record.pendingQuestion ? { pendingQuestion: { ...record.pendingQuestion,
        ...(record.pendingQuestion.options ? { options: [...record.pendingQuestion.options] } : {}) } } : {}) };
  }

  private cloneReceipt(receipt: SubagentReceipt): SubagentReceipt {
    return JSON.parse(JSON.stringify(receipt)) as SubagentReceipt;
  }
}
