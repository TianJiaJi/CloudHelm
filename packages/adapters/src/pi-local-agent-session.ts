import { mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { BusinessTool, SessionProfile, SubagentResourceSnapshot } from '@cloudhelm/core';
import { redactOutput } from '@cloudhelm/core';
import type { StopReason } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager,
  type AgentSession } from '@earendil-works/pi-coding-agent';
import { conversationOutputTokens } from './model-capacity.js';
import { meterModelRequest, type ReserveModelAttempt } from './model-request-meter.js';
import { isolatedModelRuntime, resolveSessionModel } from './pi-session-model.js';
import { disposeWithExtensionShutdown, startHeadlessExtensions } from './pi-extension-lifecycle.js';
import { materializeSubagentSkills, subagentMcpExtension } from './pi-subagent-resources.js';
import { toPiTool } from './pi-tool-validation.js';

/** Builtin Pi tool surface granted to a subagent: the read/edit/shell quartet
 * plus the search/list companions. Remote channels (ssh/scp/rsync) are not
 * part of this surface and never were Pi builtins. */
export const SUBAGENT_BUILTIN_TOOLS = ['+read', '+bash', '+edit', '+write', '+grep', '+find', '+ls', '+powershell'] as const;

export const SUBAGENT_MIRROR_TEXT_MAX = 2000;

/** Canonical mirror text pipeline: redaction first, then the 2000-character
 * cut. Custom-tool mirrors (ask_main/push_artifact) reuse the same bounds. */
export function subagentMirrorText(text: string): string {
  return redactOutput(text).slice(0, SUBAGENT_MIRROR_TEXT_MAX);
}

export type LocalAgentActionKind = 'command' | 'file-write' | 'push' | 'request';

/** Mirror action summary, structural duplicate of the contracts
 * SubagentActionEvent (adapters cannot import contracts); worker-side tests
 * pin the drift. Text passes redactOutput and is truncated to 2000
 * characters; the complete original lives only in the per-agent session
 * transcript. */
export interface LocalAgentAction {
  agentId: string;
  taskId: string;
  kind: LocalAgentActionKind;
  text: string;
  /** Builtin tool name that produced the mirror (read/ls/bash/…). */
  tool?: string;
  /** 'start' mirrors the in-flight execution, 'end' the settled one; only
   * settled executions count toward usage classification. */
  phase?: 'start' | 'end';
  isError?: boolean;
  durationMs?: number;
  createdAt: number;
}

export interface LocalAgentTurnResult {
  stopReason: StopReason;
  errorMessage?: string;
}

export interface LocalAgentSessionOptions {
  agentId: string;
  taskId: string;
  /** Agent root directory, created when missing. Holds workspace/, artifacts/
   * and the replayable session transcript. */
  directory: string;
  systemPrompt: string;
  profile: SessionProfile;
  /** Subagent custom tools (submit_handoff/ask_main/push_artifact), registered
   * beside the builtin whitelist. Their mirrors are emitted by the owning
   * manager, not by this session. */
  tools: BusinessTool[];
  /** Budget reservation for every model request this session issues. */
  reserve: ReserveModelAttempt;
  /** Enabled MCP servers and published skills (v1.5 P8): skills materialize
   * into the workspace and ride the system prompt's available_skills section;
   * MCP servers connect through the pi MCP extension. Absent injects neither. */
  resources?: SubagentResourceSnapshot;
  assertActive(): void;
  event(action: LocalAgentAction): void;
  turnSettled(result: LocalAgentTurnResult): void;
}

export interface LocalAgentSession {
  readonly workspaceDirectory: string;
  readonly artifactsDirectory: string;
  readonly sessionFile: string | undefined;
  /** True while a turn or compaction is in flight. */
  readonly busy: boolean;
  /** Enqueue one user message and trigger a turn; rejects while a turn runs. */
  send(text: string): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
}

const ACTION_KINDS: Record<string, LocalAgentActionKind> = {
  bash: 'command', powershell: 'command', read: 'command', grep: 'command', find: 'command', ls: 'command',
  write: 'file-write', edit: 'file-write'
};

/** The subject of a builtin action: the command, path or pattern the model
 * submitted, never the tool result body. */
function builtinActionSubject(toolName: string, args: unknown): string {
  const record = args !== null && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
  const field = (key: string): string => typeof record[key] === 'string' ? record[key] as string : '';
  switch (toolName) {
    case 'bash': case 'powershell': return field('command');
    case 'read': case 'write': case 'edit': return field('path');
    case 'grep': case 'find': return [field('pattern'), field('path')].filter(Boolean).join(' @ ');
    case 'ls': return field('path') || '.';
    default: return JSON.stringify(record);
  }
}

/** One embedded Pi subagent session: builtin whitelist, metered single-attempt
 * model requests, action mirrors and turn settlement. Remote channels and
 * credentials never enter this surface. */

/** Canonical artifacts directory of a subagent agent root; the ledger-side
 * push tool and the session must derive it from one place. */
export function subagentArtifactsDirectory(directory: string): string {
  return join(directory.replace(/[\\/]+$/u, ''), 'artifacts');
}

export async function createLocalAgentSession(options: LocalAgentSessionOptions): Promise<LocalAgentSession> {
  if (!/^[a-zA-Z0-9-]+$/u.test(options.agentId)) throw new Error('Invalid subagent id');
  if (!isAbsolute(options.directory)) throw new Error('Invalid subagent directory');
  const resolved = resolveSessionModel(options.profile);
  const workspaceDirectory = join(options.directory, 'workspace');
  const artifactsDirectory = subagentArtifactsDirectory(options.directory);
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  await mkdir(workspaceDirectory, { recursive: true, mode: 0o700 });
  await mkdir(artifactsDirectory, { recursive: true, mode: 0o700 });
  const resources = options.resources ?? { mcpServers: [], skills: [] };
  const skillsDirectory = await materializeSubagentSkills(workspaceDirectory, resources.skills);
  const mcpExtension = subagentMcpExtension(resources.mcpServers);
  const settings = SettingsManager.inMemory({ packages: [], retry: { enabled: false, provider: { maxRetries: 0 } },
    cacheWarming: 'off', compaction: { enabled: true, reserveTokens: conversationOutputTokens(resolved.model),
      keepRecentTokens: Math.max(1, Math.min(8000, Math.floor(resolved.model.contextWindow * 0.25))) } });
  const runtime = await isolatedModelRuntime(options.profile);
  const manager = SessionManager.create(workspaceDirectory, options.directory, { id: options.agentId });
  const loader = new DefaultResourceLoader({ cwd: workspaceDirectory, agentDir: options.directory,
    settingsManager: settings, noExtensions: true, noSkills: true, noPromptTemplates: true,
    noThemes: true, noContextFiles: true, systemPrompt: options.systemPrompt,
    ...(skillsDirectory ? { additionalSkillPaths: [skillsDirectory] } : {}),
    ...(mcpExtension ? { extensionFactories: [mcpExtension] } : {}) });
  await loader.reload();
  if (loader.getExtensions().errors.length) throw new Error('CloudHelm Pi 扩展加载失败');
  const { session, modelFallbackMessage } = await createAgentSession({ cwd: workspaceDirectory,
    agentDir: options.directory, modelRuntime: runtime, model: resolved.model, settingsManager: settings,
    sessionManager: manager, resourceLoader: loader, noTools: 'builtin', tools: [...SUBAGENT_BUILTIN_TOOLS],
    customTools: options.tools.map(toPiTool) });
  if (modelFallbackMessage) { session.dispose(); throw new Error(modelFallbackMessage); }
  // Extension events (session_start → MCP connect + mcp__ tool registration)
  // only flow after bindExtensions(); without it the MCP extension stays inert.
  await startHeadlessExtensions(session);
  return new PiLocalAgentSession(session, options, artifactsDirectory);
}

class PiLocalAgentSession implements LocalAgentSession {
  private readonly customToolNames: Set<string>;
  private readonly artifactsDir: string;
  private lastStopReason: StopReason = 'stop';
  private lastErrorMessage?: string;
  private readonly pendingToolArgs = new Map<string, unknown>();

  constructor(private readonly session: AgentSession, private readonly options: LocalAgentSessionOptions,
    artifactsDir: string) {
    this.artifactsDir = artifactsDir;
    this.customToolNames = new Set(options.tools.map((tool) => tool.name));
    // Sequential execution structurally guarantees one pending ask_main and
    // never-overlapping pushes; subagent workloads gain nothing from parallelism.
    this.session.agent.toolExecution = 'sequential';
    const stream = this.session.agent.streamFunction;
    this.session.agent.streamFunction = async (model, context, streamOptions) => {
      streamOptions?.signal?.throwIfAborted();
      options.assertActive();
      const meter = meterModelRequest({ api: model.api, purpose: 'subagent', transport: streamOptions?.transport,
        signal: streamOptions?.signal, fetch: streamOptions?.fetch, assertActive: () => options.assertActive(),
        reserve: (attempt, signal) => {
          if (attempt.attempt !== 1) throw new Error('子代理模型请求不自动重试');
          return options.reserve(attempt, signal);
        } });
      await meter.beforeStream();
      return stream(model, context, { ...streamOptions, ...(meter.fetch ? { fetch: meter.fetch } : {}),
        apiKey: options.profile.apiKey, env: {}, maxRetries: 0 });
    };
    this.session.subscribe((event) => {
      if ('parentToolCallId' in event && typeof event.parentToolCallId === 'string') return;
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        this.lastStopReason = event.message.stopReason;
        this.lastErrorMessage = event.message.errorMessage;
      }
      if (event.type === 'tool_execution_start' && !this.customToolNames.has(event.toolName)) {
        this.pendingToolArgs.set(event.toolCallId, event.args);
        options.event(this.action(event.toolName, event.args, undefined, undefined, 'start'));
      }
      if (event.type === 'tool_execution_end' && !this.customToolNames.has(event.toolName)) {
        const args = this.pendingToolArgs.get(event.toolCallId);
        this.pendingToolArgs.delete(event.toolCallId);
        options.event(this.action(event.toolName, args, event.isError, event.durationMs, 'end'));
      }
      if (event.type === 'agent_end') {
        options.turnSettled({ stopReason: this.lastStopReason,
          ...(this.lastErrorMessage ? { errorMessage: this.lastErrorMessage } : {}) });
      }
    });
  }

  get workspaceDirectory(): string { return this.session.sessionManager.getCwd(); }
  get artifactsDirectory(): string { return this.artifactsDir; }
  get sessionFile(): string | undefined { return this.session.sessionManager.getSessionFile(); }
  get busy(): boolean { return !this.session.isIdle; }

  async send(text: string): Promise<void> {
    if (!text.trim()) throw new Error('Empty subagent message');
    if (!this.session.isIdle) throw new Error('子代理回合仍在进行，不接受新指令');
    this.options.assertActive();
    await this.session.sendUserMessage(text);
    this.options.assertActive();
  }

  async abort(): Promise<void> { await this.session.abort(); }

  dispose(): void { void disposeWithExtensionShutdown(this.session); }

  private action(toolName: string, args: unknown, isError: undefined, durationMs: undefined, phase: 'start'): LocalAgentAction;
  private action(toolName: string, args: unknown, isError?: boolean, durationMs?: number, phase?: 'end'): LocalAgentAction;
  private action(toolName: string, args: unknown, isError?: boolean, durationMs?: number, phase?: 'start' | 'end'): LocalAgentAction {
    const subject = builtinActionSubject(toolName, args);
    return { agentId: this.options.agentId, taskId: this.options.taskId,
      kind: ACTION_KINDS[toolName] ?? 'command', text: subagentMirrorText(subject || toolName),
      tool: toolName, phase,
      ...(isError !== undefined ? { isError } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
      createdAt: Date.now() };
  }
}
