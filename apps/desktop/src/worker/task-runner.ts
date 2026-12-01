import type { ConversationInput, ConversationInputKind, ExecutionTerminalBinding, HostEnvironmentAccess, SubagentSkillDocument } from '@cloudhelm/core';
import { createAuditedRemoteReader } from './audited-remote-read.js';
import { createBackgroundJobTool } from './background-job-tool.js';
import { createProposeSkillTool } from './propose-skill-tool.js';
import { createReadSkillTool } from './read-skill-tool.js';
import { createBackgroundOperations, type BackgroundOperations } from './background-operations.js';
import { createWorkspaceContextTools } from './workspace-context.js';
import { decideTaskCompletion } from './task-completion.js';
import { VerificationRoundTracker } from './verification-round.js';
import { randomUUID } from 'node:crypto';
import type { PrivilegedTaskAccess } from './privileged-access.js';
import { ElevationRouteMemory } from './elevation-route-memory.js';
import { LocalAgentManager } from './local-agent-manager.js';
import { createDelegateTools } from './delegate-tools.js';
import { ConversationTerminalPool, type TerminalManager } from '@cloudhelm/application';
import { BashAnalyzer, createConversationSession } from '@cloudhelm/adapters';
import { needsTaskReviewer, resolveTaskReviewer } from './task-review-client.js';
import { TaskReviewLifetime } from './task-review-lifetime.js';
import { taskSessionEvents } from './task-session-events.js';
import type { TaskSignals } from './task-signals.js';
import { TaskRequestBudget, budgetPauseNotice } from './task-request-budget.js';
import { taskPreparation, type PreparationSnapshot } from './task-preparation.js';
import { taskContextSnapshot } from './task-context.js';
import { TaskProgress } from './task-progress.js';
import { observeProgressTools } from './task-progress-observer.js';
import { ActionRecorder } from '@cloudhelm/application';
import { createJsonlSink, withActionRecording, type JobEventNotification } from './tool-action-hook.js';
import { RequestBudgetError, PrivilegeError, privilegeGuidance, safeDiagnostic, type ConversationSession, type SessionStorage, type DiagnosticEvent, type OperationResult, type OperationExecutor, type OperationScope, type ScriptInspector } from '@cloudhelm/core';
import type { LocalScope, OperationView, InterruptionSource, UserInterruption, PreauthorizationScope, PublishPackageView, ReviewMode, ResumeReason, SubagentAgentKind, SubagentAgentRecord, SubagentAnswerPayload, SubagentResourceSnapshot, TaskStatus, TaskView } from '@cloudhelm/contracts';
import type { DelegateStatusResult, DelegateWaitResult } from '@cloudhelm/contracts';
import { isActiveTaskStatus, mergeConnectionLosses } from '@cloudhelm/contracts';
import type { RuntimeHost, RuntimeProfile } from '@cloudhelm/contracts/runtime';
import { deriveInputIntent } from './task-intent.js';
import { ExecutionScheduler } from './execution-scheduler.js';
import { IntentManager } from './intent-manager.js';
import { RecoveryManager } from './recovery-manager.js';
import { createRemoteTools } from './remote-tools.js';
import type { RemoteToolDependencies } from './remote-tool-dependencies.js';
import type { RemoteFileIo } from './remote-file-io.js';
import type { SubagentPushUpload } from './subagent-push-tool.js';
import { createFileTool } from './file-tool.js';
import { ShellRuntime } from './shell-runtime.js';
import { createShellTool } from './shell-tool.js';
import { blockedOperationFeedback } from './operation-feedback.js';
import { createTaskPrompt, type McpPromptContext } from './task-prompt.js';
import { withMcpActionRecording } from './mcp-action-recording.js';
import { AGENT_PROMPT_PREFIX } from './agent-prompt.js';
import { WorkJournal } from './work-journal.js';
import { LogicalContextTracker, createSetDefaultCwdTool } from './logical-context.js';
import { classifyConnectionLoss, connectionLossText } from './connection-loss.js';

const EMPTY_SUBAGENT_RESOURCES: SubagentResourceSnapshot = { mcpServers: [], skills: [] };

export class TaskRunner {
  private readonly elevationRoutes = new ElevationRouteMemory();
  private activePublishPackage?: PublishPackageView;
  private profile: RuntimeProfile;
  private subagentProfile?: RuntimeProfile;
  private readonly journal: WorkJournal;
  private readonly verification: VerificationRoundTracker;
  private controlVersion = 0;
  private readonly intents: IntentManager;
  private readonly execution: ExecutionScheduler;
  private readonly recovery: RecoveryManager;
  private readonly analyzer = new BashAnalyzer();
  private readonly reviews = new TaskReviewLifetime();
  private agent?: ConversationSession;
  private readonly budget: TaskRequestBudget;
  private requestCount = 0;
  private requestStarted = 0;
  private readonly progress = new TaskProgress();
  private remoteBlocked?: string;
  private readonly terminalPool: ConversationTerminalPool;
  private readonly background: BackgroundOperations;
  private stopping = false;
  private status: TaskStatus = 'draft';
  private resumeReason?: ResumeReason;
  private readonly logicalContexts: LogicalContextTracker;
  private readonly recorder: ActionRecorder;
  private readonly shell: ShellRuntime;
  private readonly localAgents: LocalAgentManager;

  constructor(
    readonly task: TaskView,
    private readonly hosts: RuntimeHost[],
    profile: RuntimeProfile,
    private readonly priorOperations: OperationView[],
    private readonly terminal: TerminalManager,
    private readonly executor: OperationExecutor,
    openTerminal: (hostId: string, taskId: string, binding: ExecutionTerminalBinding) => Promise<string>,
    private readonly signals: TaskSignals,
    private readonly readLog: (operationId: string, cursor: number) => Promise<{ text: string; nextCursor: number; more: boolean }> = async () => ({ text: '', nextCursor: 0, more: false }),
    private readonly privileged?: PrivilegedTaskAccess,
    private readonly storage?: SessionStorage,
    private readonly scripts?: ScriptInspector,
    private readonly environment?: HostEnvironmentAccess,
    priorInputs: readonly ConversationInput[] = [],
    private readonly readRemoteFile?: (hostId: string, path: string, cwd: string | undefined, signal?: AbortSignal, maxBytes?: number) => Promise<import('./remote-tool-dependencies.js').RemoteFileSnapshot>,
    private readonly verifyDefaultCwd?: (hostId: string, path: string) => Promise<{ canonical: string } | { failed: true }>,
    private readonly probeExec?: (hostId: string, command: string) => Promise<{ exitCode: number; output: string }>,
    private readonly fileIo?: RemoteFileIo,
    private readonly subagentUpload?: SubagentPushUpload,
    private readonly subagentResourcesProvider?: () => { resources: SubagentResourceSnapshot; mainAgentMcp: boolean },
    subagentProfile?: RuntimeProfile
  ) {
    const unobservedConnection = randomUUID();
    this.terminalPool = new ConversationTerminalPool(task.id, terminal, openTerminal, (hostId) => {
      const host = this.hosts.find((candidate) => candidate.id === hostId);
      if (!host) throw new Error('Host is outside this conversation');
      return { hostId, loginAs: host.username,
        connectionId: this.environment?.snapshot(hostId, host.username).connectionId ?? unobservedConnection };
    });
    this.logicalContexts = new LogicalContextTracker(task.logicalContexts,
      (value) => signals.event({ type: 'logical-context', taskId: task.id, value }));
    this.execution = new ExecutionScheduler({
      task, hosts: this.hosts, terminal, executor, analyzer: this.analyzer, scripts,
      signals: { ...signals, requestApproval: (approval) => {
        const plan = this.activePublishPackage;
        return signals.requestApproval(plan?.files.some((file) => file.operationIds.includes(approval.operationId))
          ? { ...approval, publishPackage: plan } : approval);
      } }, privileged: this.privileged, environment: this.environment,
      priorOperations, progress: this.progress, terminalPool: this.terminalPool,
      reviews: this.reviews,
      journal: () => this.journal,
      verification: () => this.verification,
      background: () => this.background,
      profile: () => this.profile,
      status: () => this.status,
      remoteBlocked: () => this.remoteBlocked,
      isRunning: () => this.isRunning(),
      agent: () => this.agent,
      controlVersion: () => this.controlVersion,
      requestGeneration: () => this.requestGeneration(),
      assertRemoteActive: () => this.assertRemoteActive(),
      setStatus: (status, summary, resumeReason) => this.setStatus(status, summary, resumeReason),
      blockRemote: (reason, human, resumeReason) => this.blockRemote(reason, human, resumeReason),
      probeUnknown: (operation, signal) => this.recovery.probeUnknown(operation, signal),
      finishRun: () => this.finishRun(),
      publishExecution: () => this.publishExecution(),
      scope: (host, terminalId, cwd) => this.scope(host, terminalId, cwd),
      logicalContext: (hostId) => this.logicalContexts.receiptContext(hostId)
    });
    this.background = createBackgroundOperations(task.id, priorOperations, this.execution.operationRecords,
      (operation) => signals.event({ type: 'operation', value: operation }), () => { if (!this.isRunning()) this.privileged?.close(); });
    // Legacy report bookkeeping is not an instruction to resume model/remote work.
    this.resumeReason = task.resumeReason === 'report' ? undefined : task.resumeReason;
    this.verification = new VerificationRoundTracker(task, this.operationViews(), signals.event);
    this.intents = new IntentManager(task, this.hosts, this.environment, signals, priorInputs, {
      agent: () => this.agent,
      profile: () => this.profile,
      status: () => this.status,
      remoteBlocked: () => this.remoteBlocked,
      resumeReason: () => this.resumeReason,
      operationViews: () => this.operationViews(),
      verificationClosed: () => this.verification.closed,
      roundOperations: () => this.verification.operations(this.operationViews()),
      completionReportVerified: () => this.journal.completionReport().reportStatus === 'verified'
    }, {
      assertRemoteActive: () => this.assertRemoteActive(),
      blockRemote: (reason, human, resumeReason) => this.blockRemote(reason, human, resumeReason),
      setStatus: (status, summary, resumeReason) => this.setStatus(status, summary, resumeReason),
      bumpControlVersion: () => { this.controlVersion++; },
      markNeedsRecovery: () => this.recovery.markNeedsRecovery(),
      releaseReplayProtection: () => { this.execution.releaseReplayProtection(); },
      clearRemoteBlocked: () => this.clearRemoteBlock(),
      resetReport: () => { this.journal.resetReport(); this.signals.event({ type: 'verification-state', taskId: this.task.id }); },
      resetProgress: () => { this.progress.reset(); },
      observeProgress: (kind, key) => { this.progress.observe(kind, key); },
      beginVerificationRound: (taskId) => { this.verification.begin(taskId); },
      preparationSnapshot: (scopes, pendingIntent) => this.preparationSnapshot(scopes, pendingIntent),
      continueWithMessage: (agent, text, document) => { void this.continueWithMessage(agent, text, document); },
      abortAgent: () => { this.agent?.abort(); }
    });
    this.profile = profile;
    this.subagentProfile = subagentProfile;
    this.requestCount = task.requestCount;
    this.budget = new TaskRequestBudget(task.id, signals.budget);
    this.localAgents = new LocalAgentManager({
      taskId: task.id,
      storageDirectory: () => this.storage?.directory,
      profile: () => this.subagentProfile ?? this.profile,
      reserve: async (attempt, signal) => {
        const budget = await this.budget.reserve(attempt, signal);
        this.requestCount = Math.max(this.requestCount, budget.totalUsed);
        this.signals.event({ type: 'task-status', taskId: this.task.id, status: this.status, requestCount: this.requestCount });
      },
      assertTaskActive: () => this.assertRemoteActive(),
      hostExists: (hostId) => this.hosts.some((host) => host.id === hostId),
      localScopes: () => this.task.localScopes ?? [],
      downloadDirectory: () => this.storage ? `${this.storage.directory.replace(/[\\/]+$/u, '')}/downloads` : undefined,
      resources: () => this.currentResources(),
      event: (event) => this.signals.event(event),
      parentTurnActive: () => this.agent?.isStreaming === true,
      diagnostic: (event) => this.diagnostic(event),
      ...(this.subagentUpload ? { push: {
        upload: this.subagentUpload,
        ensureTerminal: (hostId) => this.ensureTerminal(hostId),
        scope: (host, terminalId, cwd) => this.scope(host, terminalId, cwd),
        runOperation: (gate, operation, signal, label) => this.execution.runOperation(gate, operation, signal, label),
        createGate: (executor) => this.execution.createGate(executor),
        hostOf: (hostId) => this.hosts.find((host) => host.id === hostId)
      } } : {})
    });
    this.recovery = new RecoveryManager({
      hosts: this.hosts, terminal, terminalPool: this.terminalPool, budget: this.budget,
      agent: () => this.agent,
      status: () => this.status,
      resumeReason: () => this.resumeReason,
      controlVersion: () => this.controlVersion,
      operationViews: () => this.operationViews(),
      connectionLosses: () => this.task.connectionLosses ?? [],
      bumpControlVersion: () => ++this.controlVersion,
      setStatus: (status, summary, resumeReason) => this.setStatus(status, summary, resumeReason),
      blockRemote: (reason, human, resumeReason) => this.blockRemote(reason, human, resumeReason),
      clearRemoteBlocked: () => this.clearRemoteBlock(),
      resetProgress: () => { this.progress.reset(); },
      finishRun: () => this.finishRun(),
      event: (event) => this.signals.event(event),
      ensureTerminal: (hostId) => this.ensureTerminal(hostId),
      scope: (host, terminalId, cwd) => this.scope(host, terminalId, cwd),
      runRecoveryProbe: (probe, signal) => this.execution.runRecoveryProbe(probe, signal)
    });
    this.journal = new WorkJournal(task.id, () => this.operationViews(), signals.event, this.readLog,
      (operation) => this.executor.reconcile?.(operation.hostId, operation.id) ?? false, (operation) => {
      this.execution.setOperation(operation);
      this.progress.observe('resolution', JSON.stringify([operation.id, operation.reconciliation?.kind]));
      this.signals.event({ type: 'operation', value: operation });
      this.publishExecution();
    }, () => this.verificationOperations(), () => this.verification.id, task.report);
    this.recorder = new ActionRecorder(
      storage ? createJsonlSink(`${storage.directory.replace(/[\\/]+$/u, '')}/actions.jsonl`,
        (error) => this.diagnostic({ event: 'action-recorder.sink-failed', error: String(error), level: 'error' })) : undefined,
      (error) => this.diagnostic({ event: 'action-recorder.failed', error: String(error), level: 'error' }));
    this.shell = new ShellRuntime({ taskId: task.id, hosts: this.hosts, terminal, executor,
      background: this.background, ensureTerminal: (hostId) => this.ensureTerminal(hostId),
      scope: (host, terminalId, cwd) => this.scope(host, terminalId, cwd),
      runOperation: (gate, operation, signal, label) => this.execution.runOperation(gate, operation, signal, label),
      createGate: (custom) => this.execution.createGate(custom), operations: () => this.operationViews(),
      assertActive: () => this.assertRemoteActive(), probeExec });
  }

  /** W4: shared resource snapshot getters — one provider feeds subagents, the
   *  skills index and the direct-MCP prompt context alike. */
  private selectedSkills: readonly string[] = [];
  private currentResources(): SubagentResourceSnapshot {
    const resources = this.subagentResourcesProvider?.().resources ?? EMPTY_SUBAGENT_RESOURCES;
    const selected = this.task.mcpConnectorIds;
    return { mcpServers: selected === undefined ? resources.mcpServers : resources.mcpServers.filter(({ id }) => selected.includes(id)),
      skills: resources.skills.filter(({ id, disableModelInvocation }) => !disableModelInvocation || this.selectedSkills.includes(id)) };
  }
  private currentSkills(): SubagentSkillDocument[] {
    return this.currentResources().skills;
  }
  private mcpPromptContext(): McpPromptContext {
    const current = this.subagentResourcesProvider?.();
    return { direct: current?.mainAgentMcp === true, servers: this.currentResources().mcpServers };
  }

  private async initializeSession(thinkingLevel?: import('@cloudhelm/core').ThinkingLevel): Promise<void> {
    const gate = this.execution.createGate();
    const selectElevation = this.privileged?.selectElevation;
    const remoteDeps: RemoteToolDependencies = { hosts: this.hosts,
      taskId: this.task.id, controlledFiles: this.executor.supportsFileTransactions, fileBinding: () => this.requestGeneration(), fileOperations: () => this.operationViews(),
      refused: (tool, code) => this.diagnostic({ event: 'tool.refused', tool, errorCode: code }),
      background: (signal, run) => this.background.withLifetime(signal, run),
      ensureTerminal: async (id, sessionId) => {
        this.assertRemoteActive();
        if (sessionId) {
          if (!this.privileged) throw new Error('Root sessions unavailable');
          return this.privileged.terminal(sessionId, id);
        }
        return this.ensureTerminal(id);
      },
      selectElevation: selectElevation && ((host, operation, signal) => this.elevationRoutes.choose(host.id,
        () => this.elevationBinding(host), () => selectElevation(host, operation, signal), signal)),
      elevationBinding: (host) => this.elevationBinding(host),
      withPublishPackage: this.privileged?.previewPublishPackage
        ? (host, plan, signal, run) => this.withPublishPackage(host, plan, signal, run) : undefined,
      requestRoot: async (host, command, cwd, reason, signal, method) => {
        this.assertRemoteActive();
        if (!this.privileged) throw new Error('Root sessions unavailable');
        try { return await this.privileged.request(host, command, cwd, reason, this.intents.goal(), gate, signal, this.intents.snapshot(), method); }
        catch (error) { this.blockRemote(error instanceof PrivilegeError ? privilegeGuidance(error.feedback) : '提权上下文未建立；直接su通常需要root密码而非sudo密码。请处理后点击继续AI或明确发送下一步指令。', false, 'interrupted'); throw error; }
      }, scope: (host, id, cwd) => this.scope(host, id, cwd),
      readRemoteFile: createAuditedRemoteReader(this.task.id, this.hosts, this.readRemoteFile,
        this.signals, () => this.assertRemoteActive(), this.execution.operationRecords),
      runOperation: async (gate, operation, signal, label, onFileInspection) => {
        const feedback = await this.execution.runOperation(gate, operation, signal, label, false, onFileInspection);
        if (operation.kind === 'command' && operation.privilege === 'root' && (feedback.result?.privilege?.method === 'su'
          || feedback.result?.status === 'unknown' || feedback.result?.status === 'handed-over')) this.invalidateElevation();
        return feedback;
      },
      confirmedRootSessions: () => this.privileged?.confirmed?.() ?? [],
      probeExec: this.probeExec };
    const remoteTools = [...createRemoteTools(remoteDeps, gate),
      ...(this.fileIo ? [createFileTool(remoteDeps, gate, { io: this.fileIo,
        downloadDirectory: this.storage ? `${this.storage.directory.replace(/[\\/]+$/u, '')}/downloads` : undefined })] : [])];
    // W4: one snapshot per session creation — the direct-MCP switch and the
    // connector list only take effect for newly created conversations.
    const mcp = this.mcpPromptContext();
    const currentSystemPrompt = createTaskPrompt(this.task, this.hosts, () => this.operationViews(), () => this.verificationOperations(), this.privileged, () => this.journal.hasReport(), () => this.intents.snapshot(), () => this.journal.submissionClosed(), this.environment, () => !!this.storage, () => this.currentSkills(), () => mcp);
    this.agent = await createConversationSession({
      thinkingLevel, profile: this.profile, storage: this.storage,
      mcpServers: mcp.direct ? mcp.servers : undefined,
      inputSelected: (input) => this.intents.inputSelected(input), inputDelivered: (id, entryId) => this.intents.inputDelivered(id, entryId),
      inputHistoryAllowed: (id) => this.intents.inputHistoryAllowed(id),
      queryReferenceAllowed: (id) => this.execution.hasOperation(id) || this.hosts.some((host) => host.id === id)
        || this.terminalPool.owns(id) || this.execution.operationsSnapshot().some((op) => op.executionJob?.jobId === id),
      systemPrompt: currentSystemPrompt(), currentSystemPrompt, systemPromptPrefix: AGENT_PROMPT_PREFIX,
      tools: withActionRecording(observeProgressTools([...remoteTools, createSetDefaultCwdTool({ hosts: this.hosts,
        verify: this.verifyDefaultCwd ? (hostId: string, path: string) => this.verifyDefaultCwd!(hostId, path) : undefined,
        apply: (hostId, loginAs, canonical) => this.logicalContexts.setExplicit(hostId, loginAs, canonical, () => this.reviews.invalidate()),
        assertActive: () => this.assertRemoteActive() }),
        createShellTool({ runtime: this.shell, gate: () => gate,
          refused: (tool, code) => this.diagnostic({ event: 'tool.refused', tool, errorCode: code }) }),
        createBackgroundJobTool({ background: this.background, terminal: this.terminal,
        executor: this.executor, hosts: this.hosts, operations: () => this.operationViews(), assertActive: () => this.assertRemoteActive(),
        scope: (host, id, cwd) => this.scope(host, id, cwd), runOperation: (gate, operation, signal, label) => this.execution.runOperation(gate, operation, signal, label),
        createGate: (executor) => this.execution.createGate(executor) }),
        ...createWorkspaceContextTools(this.task.id, this.hosts, () => this.operationViews(), this.environment, () => this.assertRemoteActive(),
          () => this.shell.jobSummaries()),
        ...createDelegateTools(this.localAgents, { storageAvailable: () => !!this.storage }),
        createReadSkillTool(() => this.currentSkills()),
        createProposeSkillTool(() => this.assertRemoteActive(), (draft) =>
          this.signals.event({ type: 'skill-draft-proposed', taskId: this.task.id, draft, origin: 'main' })),
        ...this.journal.tools().filter((tool) => tool.name !== 'submit_verification')], this.progress, () => this.operationViews()),
        { taskId: this.task.id, recorder: this.recorder, jobEvents: () => this.drainJobEvents() }),
      clarification: { ask: (id, questions, signal) => {
        this.assertRemoteActive();
        return this.intents.askClarification(id, questions, signal);
      } },
      assertActive: () => this.assertRemoteActive(),
      requestGeneration: () => this.requestGeneration(),
      beforeRequest: async (purpose, profile, attempt, signal) => {
        this.assertRemoteActive();
        if (this.progress.stalled) {
          this.setStatus('paused', '连续无进展，请检查后继续。');
          throw new Error('Conversation progress limit reached');
        }
        let roundId: string;
        try { const budget = await this.budget.reserve(attempt, signal); this.requestCount = budget.totalUsed; roundId = budget.roundId; }
        catch (error) {
          const pause = error instanceof RequestBudgetError ? budgetPauseNotice(error) : undefined;
          if (pause && this.status === 'running') this.setStatus('paused', pause.message, pause.reason);
          throw error;
        }
        this.assertRemoteActive(); signal?.throwIfAborted();
        // Pi's session profile may still carry an older extra reviewer object.
        // Reviewer policy is worker-owned and updated independently of model selection.
        this.profile = { ...this.profile, ...profile, reviewer: this.profile.reviewer };
        this.requestStarted = Date.now();
        this.signals.event({ type: 'model-request', taskId: this.task.id,
          model: { provider: profile.provider, modelId: profile.modelId }, purpose, roundId, logicalRequestId: attempt.logicalRequestId, attempt: attempt.attempt, transport: attempt.transport, request: this.requestCount, createdAt: Date.now() });
        this.signals.event({ type: 'task-status', taskId: this.task.id, status: this.status, requestCount: this.requestCount });
      },
      event: withMcpActionRecording(this.recorder, this.task.id, taskSessionEvents(this.task.id, { event: (event) => this.signals.event(event), usageBudget: () => this.agent ? this.preparationSnapshot().budget : undefined,
        request: () => ({ count: this.requestCount, started: this.requestStarted }), activity: () => this.publishExecution(),
        compactionFailed: (error) => { if (this.status === 'running') this.setStatus('paused', error); },
        diagnostic: (event) => this.diagnostic(event), replay: (record) => this.signals.replay?.(record), turnEnd: () => this.progress.endTurn() }))
    });
  }

  /** In-memory session/frame only; no prompt, tools, ordinary budget or task status transition. */
  async previewContext() {
    await this.initializeSession();
    return this.preparationSnapshot();
  }
  async start(restored = false, thinkingLevel?: import('@cloudhelm/core').ThinkingLevel, document?: import('@cloudhelm/core').MessageDocument, initialMessage?: string, intent?: string): Promise<void> {
    const version = this.controlVersion;
    if (!restored) this.setStatus('running');
    this.selectedSkills = restored ? [] : document?.skills?.map(({ id }) => id) ?? [];
    await this.initializeSession(thinkingLevel);
    if (!this.agent) throw new Error('对话初始化未完成');
    const interrupted = version !== this.controlVersion;
    if (restored || interrupted) { this.recovery.markNeedsRecovery(); this.setStatus('paused', undefined, this.resumeReason); return; }
    this.setStatus('running');
    try {
      this.intents.beginIntent(deriveInputIntent(initialMessage ?? this.task.goal, document, intent), document?.requestId);
      await this.agent.prompt(initialMessage ?? this.task.goal, document);
      if (this.status === 'running') this.finishRun();
    } catch (error) {
      if (this.status === 'running') this.setStatus('failed', error instanceof Error ? error.message : String(error), 'model');
    } finally { this.selectedSkills = []; }
  }

  answerClarification(id: string, answers: unknown): void { this.intents.answerClarification(id, answers); }
  cancelClarification(id: string): void { this.intents.cancelClarification(id); }

  spawnSubagent(briefing: string, targetHostId: string, kind: SubagentAgentKind): { agentId: string } {
    return this.localAgents.spawn({ briefing, targetHostId, kind });
  }
  sendSubagent(agentId: string, message: string): Promise<'answered' | 'running'> {
    return this.localAgents.send(agentId, message);
  }
  killSubagent(agentId: string): void { this.localAgents.kill(agentId); }
  waitSubagent(agentId: string, timeoutSeconds?: number): Promise<DelegateWaitResult> {
    const seconds = Math.max(1, Math.min(300, timeoutSeconds ?? 60));
    return this.localAgents.wait(agentId, seconds * 1000);
  }
  statusSubagent(agentId: string): DelegateStatusResult { return this.localAgents.status(agentId); }
  answerSubagent(answer: SubagentAnswerPayload): 'answered' { return this.localAgents.answer(answer); }
  subagentAgentRecords(): SubagentAgentRecord[] { return this.localAgents.records(); }

  preparationSnapshot(scopes: LocalScope[] = [], pendingIntent?: import('@cloudhelm/contracts').TaskIntentState): PreparationSnapshot {
    return taskContextSnapshot({ agent: this.agent, task: this.task, hosts: this.hosts, scopes, environment: this.environment,
      operations: this.operationViews(), round: this.verificationOperations(), intent: this.intents.snapshot(), pendingIntent, privileged: this.privileged,
      hasReport: this.journal.hasReport(),       needsRecovery: this.recovery.isRecoveryNeeded() || ['paused', 'failed', 'recovering', 'human-control'].includes(this.status),
      interruption: this.recovery.pendingInterruption, modelIdle: !this.agent?.isStreaming && !this.isRunning() && !this.stopping,
      remoteIdle: !this.terminal.pendingOperations(this.task.id).length && !this.operationViews().some((op) =>
        ['proposed', 'approved', 'running', 'unknown'].includes(op.status) && !op.reconciledAt) });
  }
  preparationContext(requestId: string, profile: RuntimeProfile, signal: AbortSignal, scopes: LocalScope[] = []) {
    return taskPreparation({ agent: this.agent, expectedProfile: profile, signal, profile: () => this.profile,
      generation: () => this.requestGeneration(), snapshot: () => this.preparationSnapshot(scopes),
      reserve: (attempt, requestSignal) => this.budget.reserve(attempt, requestSignal, requestId), charged: (model, budget, attempt) => {
        this.requestCount = budget.totalUsed; this.requestStarted = Date.now();
        this.signals.event({ type: 'model-request', taskId: this.task.id, purpose: 'compaction', request: this.requestCount,
          model: { provider: model.provider, modelId: model.modelId }, roundId: budget.roundId, logicalRequestId: attempt.logicalRequestId, attempt: attempt.attempt, transport: attempt.transport, createdAt: this.requestStarted });
      } });
  }

  cancelQueuedInput(id: string) { return this.intents.cancelQueuedInput(id); }

  message(text: string, document?: import('@cloudhelm/core').MessageDocument, intent?: string, preparedRevision?: string, queueMode: ConversationInputKind = 'steer'): void | Promise<void> {
    return this.intents.message(text, document, intent, preparedRevision, queueMode);
  }

  private async continueWithMessage(agent: ConversationSession, text: string, document?: import('@cloudhelm/core').MessageDocument): Promise<void> {
    try {
      await this.recovery.recoveryPreamble(agent);
      this.selectedSkills = document?.skills?.map(({ id }) => id) ?? [];
      await agent.prompt(text, document);
      if (this.status === 'running') this.finishRun();
    } catch (error) {
      if (this.status === 'running') this.setStatus('failed', error instanceof Error ? error.message : String(error), 'model');
    } finally { this.selectedSkills = []; }
  }

  pause(): void {
    this.controlVersion++; this.reviews.invalidate('canceled');
    void this.intents.stopInputQueue().catch(() => this.blockRemote('队列停止状态保存失败；请核验后重新发送。'));
    if (!['running', 'waiting-review', 'waiting-user', 'human-control'].includes(this.status)) { void this.agent?.abort(); return; }
    this.setStatus('paused', undefined, 'interrupted');
    this.intents.cancelClarification();
    this.agent?.abort();
  }

  /** §7.1 loss-time evidence snapshot, taken before pausing, terminal closure or
   * approval cancellation settles anything; later observations never revise it. */
  recordConnectionLoss(hostId: string): void {
    const existing = this.task.connectionLosses ?? [];
    const lostAt = Date.now();
    // One physical loss reaches both the user-disconnect path and the transport
    // callback synchronously; the recent-record window keeps it recorded once.
    const recent = [...existing].reverse().find((record) => record.hostId === hostId);
    if (recent && lostAt - recent.lostAt < 5000) return;
    const record = classifyConnectionLoss({ hostId, lostAt,
      operations: this.execution.operationsSnapshot(), pendingOperationIds: this.terminal.pendingOperations(this.task.id) });
    this.task.connectionLosses = mergeConnectionLosses(existing, record);
    this.recovery.markNeedsRecovery();
    this.signals.event({ type: 'connection-loss', taskId: this.task.id, value: record });
    this.signals.event({ type: 'task-message', taskId: this.task.id, role: 'system', text: connectionLossText(record), createdAt: lostAt });
  }

  resume(): Promise<void> {
    return this.recovery.resume();
  }

  ownsTerminal(terminalId: string): boolean { return this.terminalPool.owns(terminalId) || !!this.privileged?.owns(terminalId); }

  /** Finished conversations may leave the worker; live ones must stay. */
  get canDelete(): boolean { return !this.intents.hasPendingInput && !isActiveTaskStatus(this.status) && !this.agent?.isStreaming && !this.terminal.pendingOperations(this.task.id).length; }

  async close(): Promise<void> {
    this.reviews.close();
    this.localAgents.shutdown();
    await this.agent?.abort();
    await this.agent?.waitForIdle();
    this.dispose();
  }

  /** Releases the task's terminals after the conversation has been deleted. */
  dispose(): void {
    this.localAgents.shutdown();
    this.invalidateElevation();
    this.reviews.close();
    this.intents.disposeInputQueue();
    this.background.close();
    this.agent?.dispose();
    this.signals.clearCredentials?.();
    this.privileged?.close();
    this.shell.dispose();
    this.terminalPool.dispose();
  }

  addAuthorization(hosts: RuntimeHost[], scopes: LocalScope[], prepared?: import('@cloudhelm/contracts/runtime').PreparedContext & { text: string }): void {
    this.intents.addAuthorization(hosts, scopes, prepared);
  }

  private async ensureTerminal(hostId: string): Promise<string> {
    this.assertRemoteActive();
    const previous = this.terminalPool.latest(hostId), version = this.controlVersion;
    const opened = await this.terminalPool.acquire(hostId, () => {
      this.assertRemoteActive();
      if (version !== this.controlVersion) throw new Error('对话控制状态已变化，终端未投入使用');
    });
    this.assertRemoteActive();
    if (version !== this.controlVersion) throw new Error('对话控制状态已变化，终端未投入使用');
    // An occupied A and a new B coexist. Only a retired/human terminal is a replacement.
    if (previous && previous !== opened && !this.terminal.isAgentOwner(previous))
      this.signals.event({ type: 'terminal-replaced', previousTerminalId: previous, terminalId: opened });
    const host = this.hosts.find((candidate) => candidate.id === hostId);
    if (host) await this.logicalContexts.syncFromProbe(hostId, host.username, this.terminal.workingDirectory(opened), {
      verify: this.verifyDefaultCwd ? (path) => this.verifyDefaultCwd!(hostId, path) : undefined,
      invalidate: () => this.reviews.invalidate() });
    return opened;
  }

  updateHostSafety(hostId: string, mode: ReviewMode, protectedReadPaths: string[], protectedWritePaths: string[], revision: number,
    preauthorization?: PreauthorizationScope | null): void {
    const host = this.hosts.find((candidate) => candidate.id === hostId);
    if (!host) return;
    this.reviews.invalidate();
    this.invalidateElevation();
    this.signals.clearCredentials?.();
    host.defaultMode = mode;
    host.protectedReadPaths = [...protectedReadPaths];
    host.protectedWritePaths = [...protectedWritePaths];
    host.protectedPaths = [...new Set([...protectedReadPaths, ...protectedWritePaths])];
    host.policyRevision = revision;
    if (preauthorization === null) delete host.preauthorization;
    else if (preauthorization !== undefined) host.preauthorization = preauthorization;
  }

  updateConversationReviewMode(hostId: string, mode: ReviewMode, revision: number): void {
    if (!this.task.hostIds.includes(hostId)) throw new Error('Host is outside this conversation');
    this.reviews.invalidate();
    this.invalidateElevation();
    this.task.reviewModesByHost = { ...this.task.reviewModesByHost, [hostId]: mode };
    this.task.reviewRevision = revision;
  }

  private scope(host: RuntimeHost, terminalId: string, cwd?: string): OperationScope {
    const context = this.logicalContexts.get(host.id);
    // An unconfirmed default never silently falls back to a home directory or /.
    if (cwd === undefined && context?.defaultCwd === null)
      throw new Error('该主机的默认工作目录未确认（重建复核未通过或尚未重新设置），不会回退到家目录或 /。请先调用 set_default_cwd 设置已验证的默认目录，或为本操作显式指定 cwd。');
    return {
      taskId: this.task.id, hostId: host.id, cwd: cwd ?? context?.defaultCwd ?? this.terminal.workingDirectory(terminalId),
      runAs: host.username, loginAs: host.username, ...this.privileged?.scope(terminalId),
      terminalId, terminalGeneration: this.terminal.currentGeneration(terminalId), policyRevision: host.policyRevision,
      conversationRevision: this.task.reviewRevision ?? 1,
      reviewerRevision: this.profile.reviewer?.revision ?? 1,
      ...(context ? { contextRevision: context.revision } : {}),
      allowedWorkingRoots: ['/srv', '/opt', `/home/${host.username}`, '/root'],
      protectedPaths: [...host.protectedPaths], protectedReadPaths: [...(host.protectedReadPaths ?? host.protectedPaths)],
      protectedWritePaths: [...(host.protectedWritePaths ?? host.protectedPaths)], goal: this.intents.goal(), intent: this.intents.snapshot()
    };
  }

  private diagnostic(event: DiagnosticEvent): void {
    this.signals.diagnostic?.(safeDiagnostic({ ...event, taskId: this.task.id }));
  }

  /** Completed background-job notifications that ride along on the next tool result. */
  private drainJobEvents(): JobEventNotification[] {
    return [...this.shell.drainJobEvents(), ...this.localAgents.drainJobEvents()];
  }

  private assertRemoteActive(): void {
    if (this.remoteBlocked || !['running', 'waiting-review'].includes(this.status)) {
      throw new Error(this.remoteBlocked ?? 'Task is paused; wait for an explicit user continuation.');
    }
  }

  private clearRemoteBlock(): void {
    this.remoteBlocked = undefined;
    this.execution.resetDiagnosisOnly();
  }

  private blockRemote(reason: string, human = false, resumeReason?: ResumeReason): void {
    if (this.remoteBlocked) return;
    this.remoteBlocked = reason;
    void this.intents.stopInputQueue().catch(() => {});
    this.setStatus(human || this.status === 'human-control' ? 'human-control' : 'paused', reason, resumeReason);
    this.agent?.abort();
  }

  recordRemoteResult(result: OperationResult): void {
    this.execution.recordRemoteResult(result);
  }

  /** Credential auto-fill reached the private channel (spec v1.3 §5): the event
   * carries identifiers only — no secret ever enters the stream or the context. */
  recordCredentialAutofill(hostId: string, operationId: string): void {
    const marked = this.shell.markCredentialAutofill(hostId, operationId);
    this.recorder.record({ taskId: this.task.id, action: 'credential-autofill',
      params: { hostId, operationId, jobMarked: marked !== undefined },
      hostId, ...(marked !== undefined ? { terminalId: marked.terminalId, jobId: marked.jobId } : {}),
      outcome: { status: 'autofilled' }, durationMs: 0 });
  }

  /** Cross-conversation recovery resolves outcomes this task may have created earlier. */
  assertResolvableOutcome(operationId: string): void {
    this.execution.assertResolvableOutcome(operationId);
  }

  /** Applies a user risk acceptance without ever claiming an observed outcome. */
  recordRiskAcceptance(accepted: OperationView): void {
    this.execution.recordRiskAcceptance(accepted);
  }

  setReviewKey(jevKey?: string): void { this.profile = { ...this.profile, jevKey }; this.agent?.setReviewKey(jevKey); }

  needsReviewProfile(reviewer: NonNullable<RuntimeProfile['reviewer']>): boolean {
    return needsTaskReviewer(this.profile, reviewer);
  }

  setReviewProfile(reviewer: NonNullable<RuntimeProfile['reviewer']>): void {
    reviewer = resolveTaskReviewer(this.profile, reviewer);
    if (!this.needsReviewProfile(reviewer)) return;
    this.reviews.invalidate();
    this.invalidateElevation();
    this.profile = { ...this.profile, reviewer: { ...reviewer,
      revision: Math.max(reviewer.revision, (this.profile.reviewer?.revision ?? 0) + 1) } };
  }

  async requestAiDenialReview(operationId: string): Promise<void> {
    await this.execution.requestAiDenialReview(operationId);
  }

  setThinking(level: import('@cloudhelm/core').ThinkingLevel): void {
    if (!this.agent) throw new Error('会话尚未就绪');
    this.agent.setThinking(level);
  }

  setModel(profile: RuntimeProfile): void {
    if (!this.agent) throw new Error('会话尚未就绪');
    this.reviews.invalidate();
    this.invalidateElevation();
    void this.intents.stopInputQueue().catch(() => this.blockRemote('切换模型时队列取消未获确认。'));
    this.agent.select(profile);
    this.profile = { ...profile, reviewer: profile.reviewer ? {
      ...profile.reviewer, revision: Math.max(profile.reviewer.revision, (this.profile.reviewer?.revision ?? 0) + 1)
    } : undefined };
  }

  /** Settings-driven subagent model override (v1.5 P10); affects only future
   * spawns — already-running subagents keep their session model. An absent
   * profile reverts to inheriting the conversation model. */
  setSubagentModel(profile?: RuntimeProfile): void { this.subagentProfile = profile; }

  isRunning(): boolean { return ['running', 'waiting-review', 'waiting-user', 'recovering'].includes(this.status); }

  terminalInput(terminalId: string, data: string): void {
    // Ctrl+C is precise job control first: it interrupts exactly the command this
    // terminal is running, never unrelated work in the same conversation or task.
    if (data === '\u0003' && this.terminal.hasPending(terminalId)) {
      this.terminal.stopCommand(terminalId); return;
    }
    if (data === '\u0003' && this.isRunning()) { this.stopOperation('ctrl-c'); return; }
    if (this.isRunning()) throw new Error('AI 正在运行，请先停止再输入');
    if (this.terminal.hasPending(terminalId)) throw new Error('终端暂不可输入，请先停止 AI 并等待命令退出');
    // Typing is the explicit human takeover, and only this call makes the channel
    // human-owned; nothing else in the backend hands the AI terminal to a shell.
    this.terminal.releaseIdle(terminalId);
    this.terminal.input(terminalId, data, true);
  }

  stopOperation(source: InterruptionSource = 'stop-button'): void {
    if (this.stopping) return;
    const pending = this.terminal.pendingOperations(this.task.id);
    const operationIds = [...new Set([...pending, ...this.execution.operationsSnapshot().filter((op) => ['running', 'proposed', 'approved'].includes(op.status)).map((op) => op.id)])];
    if (!this.isRunning() && !pending.length && !operationIds.some((id) => !this.execution.getOperation(id)?.interruption)) return;
    this.stopping = true;
    this.publishExecution();
    const interruption: UserInterruption = { source, requestedAt: Date.now(), operationIds };
    this.recovery.recordInterruption(interruption);
    const text = source === 'terminal-close'
      ? '用户主动关闭终端，已停止本轮 AI。远端命令是否退出仍需核验；不得把这次中断当作程序自行失败或自动重试。'
      : `用户通过${source === 'ctrl-c' ? ' Ctrl+C ' : '停止按钮'}主动终止本轮执行。已请求停止远端命令，但不代表进程已退出；下一轮先核验结果，不自动重试被用户终止的操作。`;
    this.signals.event({ type: 'task-message', taskId: this.task.id, role: 'system', text, interruption, createdAt: interruption.requestedAt });
    for (const id of operationIds) {
      const op = this.execution.getOperation(id);
      if (op) { op.interruption = interruption; this.signals.event({ type: 'operation', value: op }); }
    }
    this.remoteBlocked = text;
    void this.intents.stopInputQueue().catch(() => {});
    this.agent?.clearQueue();
    // Pausing the model invalidates queued writes; it does not prove remote termination.
    this.agent?.abort();
    try { if (source !== 'terminal-close') this.terminal.stopTaskCommands(this.task.id); }
    catch (error) { this.stopping = false; throw error; }
    finally { this.pause(); this.setStatus('paused', text, 'interrupted'); }
  }

  private operationViews(): OperationView[] {
    return this.execution.operationViews();
  }

  private verificationOperations(): OperationView[] {
    return this.verification.operations(this.operationViews());
  }

  private finishRun(): void {
    this.journal.finalize(this.verification.id);
    const completion = decideTaskCompletion({ operations: this.operationViews(),
      roundOperations: this.verificationOperations(), answered: this.agent?.lastTurnAnswered ?? false,
      hasReport: this.journal.hasReport(), reportIssue: this.journal.lastReportIssue(), ...this.journal.completionReport() });
    if (completion.verificationState !== undefined) this.signals.event({ type: 'verification-state',
      taskId: this.task.id, value: completion.verificationState ?? undefined });
    if (completion.status === 'answered') this.verification.close(this.task.id);
    this.setStatus(completion.status, completion.summary, completion.resumeReason);
  }

  private async withPublishPackage(host: RuntimeHost, plan: PublishPackageView, signal: AbortSignal,
    run: (signal: AbortSignal) => ReturnType<RemoteToolDependencies['runOperation']>) {
    const report = (status: string, errorCode?: string) => this.diagnostic({
      event: 'publish-package.status', hostId: host.id, sessionId: plan.id, status, errorCode
    });
    const fail = (code: string, text: string) => {
      report('aborted', code);
      return blockedOperationFeedback(plan.id, code, text);
    };
    if (this.activePublishPackage) return fail('publish-package-busy', '当前任务已有发布工作包；未执行新的工作包。');
    const binding = this.elevationBinding(host);
    if (!binding) return fail('publish-package-unavailable', '工作包的主机绑定不可用。未执行。');
    this.activePublishPackage = plan;
    report('frozen');
    try {
      let acknowledged: boolean;
      try { acknowledged = await this.privileged!.previewPublishPackage!(host, plan, signal); }
      catch { return fail('publish-package-preview-interrupted', '工作包清单确认被中断。未执行。'); }
      if (signal.aborted || binding !== this.elevationBinding(host))
        return fail('publish-package-invalidated', '工作包的安全绑定已变化。未执行。');
      if (!acknowledged) return fail('publish-package-cancelled', '清单未确认，未提交审批或远端操作。');
      const current = () => this.activePublishPackage === plan && !signal.aborted && binding === this.elevationBinding(host);
      const credentials = this.privileged?.openPublishCredentials?.(host, plan, signal, current);
      const lifetime = credentials ? AbortSignal.any([signal, credentials.signal]) : signal;
      report('running');
      try {
        const outcome = await run(lifetime);
        report(outcome.isError ? 'aborted' : 'completed', outcome.isError ? lifetime.aborted ? 'package-revoked' : 'item-stopped' : undefined);
        return outcome;
      } finally { credentials?.close(); }
    } catch (error) {
      report('aborted', 'execution-interrupted');
      throw error;
    } finally { if (this.activePublishPackage === plan) this.activePublishPackage = undefined; }
  }

  invalidateElevation(): void {
    this.elevationRoutes.invalidate();
    this.privileged?.revokePublishCredentials?.();
  }

  private elevationBinding(host: RuntimeHost): string | undefined {
    const connection = this.privileged?.elevationConnectionGeneration?.(host.id);
    if (connection === undefined) return undefined;
    return JSON.stringify([this.elevationRoutes.revision, this.controlVersion, this.task.reviewRevision, this.profile.reviewer?.revision,
      host.id, host.address, host.port, host.fingerprint, host.username, host.jumpHostId, host.policyRevision, connection]);
  }

  private requestGeneration(): string { return JSON.stringify([this.controlVersion, this.task.reviewRevision, this.profile.reviewer?.revision, this.hosts.map((host) => [host.id, host.policyRevision, this.environment?.snapshot(host.id, host.username).connectionId])]); }
  private publishExecution(): void {
    const model = this.agent?.isStreaming || this.isRunning() ? 'running' : 'idle';
    const pending = this.terminal.pendingOperations(this.task.id).length > 0;
    const remote = pending ? 'running' : this.operationViews().some((op) => op.status === 'unknown' && !op.reconciledAt) ? 'unknown' : 'idle';
    if (model === 'idle' && !pending) this.stopping = false;
    this.signals.event({ type: 'execution', taskId: this.task.id, value: {
      model, remote, stopping: this.stopping, canStop: model === 'running' || pending,
      ...(this.execution.diagnosisRestriction ? { diagnosisRestriction: this.execution.diagnosisRestriction } : {})
    } });
  }

  private setStatus(status: TaskStatus, summary?: string, resumeReason?: ResumeReason): void {
    this.status = status;
    if (!this.isRunning()) { this.invalidateElevation(); this.reviews.invalidate('canceled'); }
    if (['paused', 'failed', 'human-control', 'recovering', 'answered'].includes(status))
      void this.intents.stopInputQueue().catch(() => this.blockRemote('待投递消息的终止状态保存失败。'));
    this.resumeReason = resumeReason;
    if (status === 'paused' || status === 'failed') this.journal.finalize(this.verification.id);
    this.publishExecution();
    if (!this.isRunning()) { this.signals.clearCredentials?.(); if (!this.background.hasLive) this.privileged?.close(); }
    // Pausing must not silently open a usable human shell; the channel stays
    // Agent-owned and idle so it can be reused instead of being consumed.
    this.signals.event({ type: 'task-status', taskId: this.task.id, status, summary, resumeReason, requestCount: this.requestCount });
  }
}
