import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Type } from 'typebox';
import type { BusinessTool, ModelRequestAttempt, SubagentResourceSnapshot } from '@cloudhelm/core';
import type { SubagentActionEvent } from '@cloudhelm/contracts';
import { createLocalAgentSession, SUBAGENT_BUILTIN_TOOLS, SUBAGENT_MIRROR_TEXT_MAX, subagentMirrorText,
  type LocalAgentAction, type LocalAgentSession, type LocalAgentSessionOptions, type LocalAgentTurnResult } from '../../packages/adapters/src/pi-local-agent-session.js';
import { fixtureMessageText, openAiFixture } from './pi-session-fixture.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const CUSTOM_TOOL_NAMES = ['submit_handoff', 'ask_main', 'push_artifact'];

function customTool(name: string): BusinessTool {
  return { name, label: name, description: name, parameters: Type.Object({}), replay: 'never',
    execute: async () => ({ content: [{ type: 'text', text: `${name} ok` }], details: undefined }) };
}

async function setup(reply: Parameters<typeof openAiFixture>[0],
  overrides: { resources?: SubagentResourceSnapshot } = {}): Promise<{
  session: LocalAgentSession; fixture: Awaited<ReturnType<typeof openAiFixture>>;
  actions: LocalAgentAction[]; turns: LocalAgentTurnResult[]; attempts: ModelRequestAttempt[]; directory: string;
}> {
  const fixture = await openAiFixture(reply);
  cleanup.push(fixture.close);
  const directory = await mkdtemp(join(tmpdir(), 'cloudhelm-subagent-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const actions: LocalAgentAction[] = [];
  const turns: LocalAgentTurnResult[] = [];
  const attempts: ModelRequestAttempt[] = [];
  const session = await createLocalAgentSession({
    agentId: 'sa-test-1', taskId: 'task-1', directory,
    systemPrompt: 'You are the isolated subagent test assistant.',
    profile: { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'key-only-in-memory', baseUrl: fixture.baseUrl },
    tools: CUSTOM_TOOL_NAMES.map(customTool),
    ...(overrides.resources ? { resources: overrides.resources } : {}),
    reserve: (attempt) => { attempts.push(structuredClone(attempt)); },
    assertActive() {}, event: (action) => { actions.push(structuredClone(action)); },
    turnSettled: (result) => { turns.push(structuredClone(result)); }
  });
  cleanup.push(() => session.dispose());
  return { session, fixture, actions, turns, attempts, directory };
}

function instructionsOf(f: { fixture: Awaited<ReturnType<typeof openAiFixture>> }): string {
  return f.fixture.requests[0]!.messages.filter((message) => ['system', 'developer'].includes(message.role))
    .map(fixtureMessageText).join('\n');
}

describe('local subagent session', () => {
  it('creates the agent directory layout, binds the workspace cwd and persists the transcript after the first turn', async () => {
    const f = await setup(async () => ({ text: '已核实环境。' }));
    expect(f.session.workspaceDirectory).toBe(join(f.directory, 'workspace'));
    expect(f.session.artifactsDirectory).toBe(join(f.directory, 'artifacts'));
    expect(f.session.busy).toBe(false);
    const file = f.session.sessionFile;
    expect(file).toBeDefined();
    expect(file!.startsWith(f.directory)).toBe(true);
    await f.session.send('检查本地环境并简报。');
    await vi.waitFor(() => expect(f.turns).toEqual([{ stopReason: 'stop' }]), { timeout: 5000 });
    expect(f.session.busy).toBe(false);
    const instructions = f.fixture.requests[0]!.messages.filter((message) => ['system', 'developer'].includes(message.role))
      .map(fixtureMessageText).join('\n');
    expect(instructions).toContain('isolated subagent test assistant');
    const entries = (await readdir(f.directory)).sort();
    expect(entries).toContain('artifacts');
    expect(entries).toContain('workspace');
    const transcripts = entries.filter((entry) => entry.endsWith('.jsonl'));
    expect(transcripts).toHaveLength(1);
    expect(join(f.directory, transcripts[0]!)).toBe(file);
    expect(await readFile(file!, 'utf8')).toContain('检查本地环境并简报。');
  });

  it('grants exactly the eight whitelisted builtins plus the three subagent customs and no remote channel (I1)', async () => {
    expect([...SUBAGENT_BUILTIN_TOOLS]).toEqual(['+read', '+bash', '+edit', '+write', '+grep', '+find', '+ls', '+powershell']);
    const f = await setup(async () => ({ text: '完成。' }));
    await f.session.send('开始');
    await vi.waitFor(() => expect(f.turns).toHaveLength(1), { timeout: 5000 });
    const names = (f.fixture.requests[0]!.tools ?? []).map((tool) => tool.function.name).sort();
    expect(names).toEqual([...CUSTOM_TOOL_NAMES, 'bash', 'edit', 'find', 'grep', 'ls', 'powershell', 'read', 'write'].sort());
    for (const absent of ['ssh', 'scp', 'rsync', 'terminal', 'file', 'ask_user', 'codemode', 'tool_search']) {
      expect(names).not.toContain(absent);
    }
  });

  it('mirrors builtin executions with kind mapping and redaction; custom tools are mirrored by the manager, not here', async () => {
    let request = 0;
    let outPath = '';
    const f = await setup(async () => {
      request += 1;
      if (request === 1) return { calls: [
        { id: 'c1', name: 'write', arguments: { path: outPath, content: 'x' } },
        { id: 'c2', name: 'read', arguments: { path: outPath } },
        { id: 'c3', name: 'bash', arguments: { command: 'echo password=hunter2' } }
      ] };
      if (request === 2) return { calls: [{ id: 'c4', name: 'ask_main', arguments: {} }] };
      return { text: '完成。' };
    });
    outPath = join(f.session.workspaceDirectory, 'out.txt');
    await f.session.send('执行本地操作并汇报。');
    await vi.waitFor(() => expect(f.turns).toEqual([{ stopReason: 'stop' }]), { timeout: 5000 });
    expect(f.actions).toHaveLength(6); // write/read/bash start+end mirrors only
    const writeActions = f.actions.filter((action) => action.text === outPath);
    expect(writeActions).toHaveLength(4);
    expect(writeActions.filter((action) => action.kind === 'file-write')).toHaveLength(2);
    expect(writeActions.filter((action) => action.kind === 'command')).toHaveLength(2);
    expect(writeActions.find((action) => action.kind === 'file-write' && action.isError === false)?.durationMs)
      .toBeGreaterThanOrEqual(0);
    const bashActions = f.actions.filter((action) => action.text === 'echo password=[REDACTED]');
    expect(bashActions).toHaveLength(2);
    expect(bashActions[0]).toMatchObject({ agentId: 'sa-test-1', taskId: 'task-1', kind: 'command' });
    expect(bashActions[0]!.isError).toBeUndefined(); // start mirror carries no outcome yet
    expect(bashActions[1]).toMatchObject({ kind: 'command' });
    expect(typeof bashActions[1]!.isError).toBe('boolean');
    expect(typeof bashActions[1]!.durationMs).toBe('number');
    expect(f.actions.some((action) => action.text.includes('hunter2'))).toBe(false);
    expect(f.actions.some((action) => action.text.includes('ask_main') || action.text.includes('继续吗'))).toBe(false);
    for (const action of f.actions) {
      expect(action.text.length).toBeLessThanOrEqual(SUBAGENT_MIRROR_TEXT_MAX);
      expect(typeof action.createdAt).toBe('number');
    }
  });

  it('meters every model request once as purpose subagent and never auto-retries a retryable 503', async () => {
    const f = await setup(async () => ({ error: 'service unavailable', status: 503, errorType: 'server_error' }));
    await f.session.send('开始');
    await vi.waitFor(() => expect(f.turns).toHaveLength(1), { timeout: 5000 });
    expect(f.fixture.requests).toHaveLength(1); // the rejected second reservation never reaches the wire
    expect(f.attempts).toHaveLength(1);
    expect(f.attempts[0]).toMatchObject({ purpose: 'subagent', attempt: 1, transport: 'http' });
    expect(f.attempts[0]!.logicalRequestId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
    expect(f.turns[0]!.stopReason).toBe('error');
  });

  it('rejects a second instruction while the turn runs and reports aborted turns', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanup.push(release);
    const f = await setup(async () => ({ text: '处理中。', afterReasoning: () => held }));
    const run = f.session.send('第一个指令');
    const outcome = run.catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.fixture.requests).toHaveLength(1), { timeout: 5000 });
    await expect(f.session.send('第二个指令')).rejects.toThrow('子代理回合仍在进行');
    await f.session.abort();
    release();
    await outcome;
    await vi.waitFor(() => expect(f.turns.at(-1)?.stopReason).toBe('aborted'), { timeout: 5000 });
  });

  it('injects enabled skills into the system prompt available_skills section (P8)', async () => {
    const f = await setup(async () => ({ text: '完成。' }), {
      resources: { mcpServers: [], skills: [
        { id: 'deploy-checks', description: '部署前检查清单', body: '逐项核对回滚与备份。' }
      ] }
    });
    await f.session.send('开始');
    await vi.waitFor(() => expect(f.turns).toHaveLength(1), { timeout: 5000 });
    const instructions = instructionsOf(f);
    expect(instructions).toContain('<available_skills>');
    expect(instructions).toContain('deploy-checks');
    expect(instructions).toContain('部署前检查清单');
    expect(instructions).toContain('isolated subagent test assistant'); // the base prompt stays intact
  });

  it('injects no skill section when the snapshot carries no resources', async () => {
    const f = await setup(async () => ({ text: '完成。' }));
    await f.session.send('开始');
    await vi.waitFor(() => expect(f.turns).toHaveLength(1), { timeout: 5000 });
    expect(instructionsOf(f)).not.toContain('<available_skills>');
  });

  it('rejects malformed agent ids and non-absolute directories before creating anything', async () => {
    const fixture = await openAiFixture(async () => ({ text: 'x' }));
    cleanup.push(fixture.close);
    const directory = await mkdtemp(join(tmpdir(), 'cloudhelm-subagent-invalid-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const base: LocalAgentSessionOptions = { agentId: 'sa-x', taskId: 't-1', directory,
      systemPrompt: 's', profile: { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'k', baseUrl: fixture.baseUrl },
      tools: [], reserve: () => {}, assertActive() {}, event: () => {}, turnSettled: () => {} };
    await expect(createLocalAgentSession({ ...base, agentId: 'bad id' })).rejects.toThrow('Invalid subagent id');
    await expect(createLocalAgentSession({ ...base, agentId: 'sa/x' })).rejects.toThrow('Invalid subagent id');
    await expect(createLocalAgentSession({ ...base, directory: 'relative/path' })).rejects.toThrow('Invalid subagent directory');
    expect((await readdir(directory)).length).toBe(0);
  });

  it('redacts before the mirror cut', () => {
    expect(subagentMirrorText('echo password=hunter2')).toBe('echo password=[REDACTED]');
    expect(subagentMirrorText('x'.repeat(SUBAGENT_MIRROR_TEXT_MAX + 1000))).toHaveLength(SUBAGENT_MIRROR_TEXT_MAX);
  });

  it('pins the adapters mirror action to the contracts projection (drift guard)', () => {
    const action: LocalAgentAction = { agentId: 'sa-1', taskId: 'task-1', kind: 'push', text: 'x', tool: 'push_artifact', phase: 'end', isError: false, durationMs: 5, createdAt: 1 };
    const projected: SubagentActionEvent = action;
    expect(projected.kind).toBe('push');
    expect(projected.tool).toBe('push_artifact');
    expect(projected.phase).toBe('end');
    const requestAction: LocalAgentAction = { ...action, kind: 'request' };
    const requestProjection: SubagentActionEvent = requestAction;
    expect(requestProjection.kind).toBe('request');
  });
});
