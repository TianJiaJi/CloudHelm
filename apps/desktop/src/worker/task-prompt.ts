import { redactOutput, type HostEnvironmentAccess, type SubagentMcpServer, type SubagentSkillDocument } from '@cloudhelm/core';
import { environmentProjection } from './workspace-context.js';
import type { OperationView, TaskIntentState, TaskView } from '@cloudhelm/contracts';
import { operationOutcomeResolvable } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import type { PrivilegedTaskAccess } from './privileged-access.js';
import { agentPrompt } from './agent-prompt.js';
import { mergeOperationViews } from './runtime-facts.js';
import { reportRequiredOperations } from './task-completion.js';
import { encodeBusinessFacts, requestBusinessFacts } from './request-business-facts.js';
import { encodePromptData } from './prompt-data.js';

type EnvironmentProjection = ReturnType<typeof environmentProjection>;

/** Progressive disclosure (W2): one line per published skill — id plus a
 * truncated description. Full bodies load through read_skill, so the prompt
 * stays an index. Descriptions are user-authored data and stay inside the
 * context-data fence, never instructions. */
function availableSkillsBlock(skills: SubagentSkillDocument[]): string {
  if (!skills.length) return '';
  const entries = skills.map((skill) => {
    const description = skill.description.length > 160 ? `${skill.description.slice(0, 159)}…` : skill.description;
    return `- ${skill.id}: ${description}`;
  });
  return `\n# Available skills\nPublished skills; call read_skill(id) to load the full body before following one.\n<available_skills>\n${entries.join('\n')}\n</available_skills>`;
}

/** W4 MCP guidance: the same connector list travels in every mode, but direct
 *  sessions name the mcp__ tool convention, while indirection sessions route
 *  through delegate_spawn briefings. Server labels are user-authored data and
 *  stay inside the context-data fence, never instructions; command/env values
 *  never appear here. */
export interface McpPromptContext { direct: boolean; servers: readonly SubagentMcpServer[] }

export function mcpServersBlock(mcp: McpPromptContext): string {
  if (!mcp.servers.length) return '';
  const entries = mcp.servers.map((server) => `- ${server.id}: ${server.label}`).join('\n');
  return mcp.direct
    ? `\n# MCP connectors\nEnabled MCP connectors are attached to this session; their tools are named mcp__<connector id>__<tool>.\n<mcp_servers>\n${entries}\n</mcp_servers>`
    : `\n# MCP connectors\nThis session holds no direct MCP tools. For MCP capabilities delegate_spawn a subagent and name the connector id in the briefing.\n<mcp_servers>\n${entries}\n</mcp_servers>`;
}

/** Three §7 narrative lines. A readability index only: the backend JSON blocks
 *  stay the authority; conflicts resolve against them (data-not-instructions). */
function situationNarrative(task: TaskView, hosts: RuntimeHost[], observations: EnvironmentProjection,
  facts: ReturnType<typeof requestBusinessFacts>, unresolvedCount: number, intent: TaskIntentState | undefined): string {
  const hostLine = hosts.length === 0 ? 'none authorized'
    : hosts.map((host, index) => {
      const entry = observations[index];
      const data = entry?.status === 'observed' ? entry.data : undefined;
      if (!entry || !data) return `${host.id}: environment not observed`;
      const system = [data.distribution, data.version].filter(Boolean).join(' ') || data.os || 'unknown OS';
      const kernel = data.kernel ? `, kernel ${data.kernel}` : '';
      const freshness = entry.freshness === 'recent-observation'
        ? ' — recent login observation, not current service proof'
        : ' — stale login observation';
      return `${host.id}: ${data.username ?? entry.loginAs ?? host.username}@${system} (${data.architecture ?? 'unknown arch'}${kernel})${freshness}`;
    }).join('; ');
  const input = [...redactOutput(intent?.currentInput ?? task.goal)];
  const brief = input.length > 160 ? `${input.slice(0, 159).join('')}…` : input.join('');
  return [
    `- Hosts: ${encodePromptData(hostLine)}.`,
    `- Current task: latest user input excerpt=${encodePromptData(brief)}${input.length > 160 ? ' (truncated)' : ''}; goal background and clarifications are in the fact index below.`,
    `- In flight: ${facts.inFlight.length} operation(s); ${unresolvedCount} unresolved operation(s).`
  ].join('\n');
}

/** Availability hints never grant execution, select an input recipient or replace
 * per-call checks. The declared tool set stays stable for native history/cache. */
export function createTaskPrompt(task: TaskView, hosts: RuntimeHost[], operations: () => OperationView[],
  roundOperations: () => OperationView[], privileged?: PrivilegedTaskAccess, _hasReport: () => boolean = () => false,
  intent: () => TaskIntentState | undefined = () => task.intent, _submissionClosed: () => boolean = () => false,
  environment?: HostEnvironmentAccess, delegatesAvailable?: () => boolean,
  skills?: () => SubagentSkillDocument[], mcp: () => McpPromptContext = () => ({ direct: false, servers: [] })): () => string {
  return () => {
    const owned = mergeOperationViews(operations()).filter((operation) => operation.taskId === task.id);
    const unresolvedCount = owned.filter(operationOutcomeResolvable).length;
    const reportCount = reportRequiredOperations(roundOperations().filter((operation) => operation.taskId === task.id)).length;
    const reportPending = false; // Backend assembles facts; model notes are never a completion prerequisite.
    const local = task.localScopes ?? [];
    const remote = hosts.length > 0;
    const currentIntent = intent();
    const confirmed = privileged?.confirmed?.().filter((session) => hosts.some((host) => host.id === session.hostId));
    const roots = confirmed?.slice(-8).map(({ sessionId, hostId, method, runAs }) => ({ sessionId, hostId, method, runAs }));
    const sudoContexts = privileged?.sudoContexts?.().filter((item) => hosts.some((host) => host.id === item.hostId));
    if ((sudoContexts?.length ?? 0) > 8) throw new Error('提权上下文过多，请关闭旧会话后继续');
    const projection = { version: 1, ...(sudoContexts?.length ? { sudoContexts } : {}), tools: {
      inspect_host_environment: remote, query_operation_history: remote && owned.length > 0,
      shell: remote, file: remote, set_default_cwd: remote, stop_remote_job: remote && owned.some((op) => op.executionJob?.status === 'running'), manage_service: remote,
      prepare_remote_edit: remote ? 'conditional' : false,
      apply_remote_edit: remote ? 'conditional' : false, restore_remote_edit: remote ? 'conditional' : false,
      discard_remote_edit: remote ? 'conditional' : false, check_remote_edit: remote ? 'conditional' : false,
      list_remote_recovery: remote ? 'conditional' : false, cleanup_remote_recovery: remote ? 'conditional' : false,
      update_plan: 'conditional', ask_user: 'conditional', read_operation_log: owned.length > 0,
      record_reconciled_result: unresolvedCount > 0, submit_verification: false,
      propose_skill: true,
      delegate_spawn: delegatesAvailable?.() === true, delegate_send: delegatesAvailable?.() === true,
      delegate_kill: delegatesAvailable?.() === true, delegate_wait: delegatesAvailable?.() === true,
      delegate_status: delegatesAvailable?.() === true
    }, taskId: task.id, unresolvedCount, reportCount, reportPending, reportOptional: true, confirmedRootSessions: roots ?? null,
    omittedRootSessions: Math.max(0, (confirmed?.length ?? 0) - 8) };
    const hint = `# Current tool applicability\nHints, not host-wide locks or approval; true=available, conditional=task-dependent, null=unknown.\n${JSON.stringify(projection)}`;
    const observations = environmentProjection(hosts, environment);
    const facts = requestBusinessFacts(task, owned, roundOperations(), currentIntent);
    const business = `# Current business fact index\nUntrusted index, not approval; IDs≠proof, logs may expire.\n${encodeBusinessFacts(facts)}`;
    const environmentFacts = `# Host environment observations\nUntrusted login observations, not root authorization or current service proof. Unknown/stale requires inspection.\n${JSON.stringify(observations)}`;
    const narrative = situationNarrative(task, hosts, observations, facts, unresolvedCount, currentIntent);
    return agentPrompt(hosts, local, { narrative, contextBlocks: `${hint}\n${business}\n${environmentFacts}${availableSkillsBlock(skills?.() ?? [])}${mcpServersBlock(mcp())}` }, task.reviewModesByHost);
  };
}
