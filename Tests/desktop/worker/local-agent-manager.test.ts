import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent, SubagentActionEvent, SubagentAgentRecord, SubagentReceipt } from '@cloudhelm/contracts';
import { LocalAgentManager, LOCAL_AGENT_BRIEFING_MAX } from '../../../apps/desktop/src/worker/local-agent-manager.js';
import { fixtureMessageText, openAiFixture } from '../../adapters/pi-session-fixture.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const RESEARCH_RECEIPT: SubagentReceipt = { kind: 'research', conclusion: '结论明确', evidence: ['e1'], alternatives: ['a1'], validity: '适用于测试' };

interface Harness {
  manager: LocalAgentManager;
  fixture: Awaited<ReturnType<typeof openAiFixture>>;
  events: AppEvent[];
  storageDirectory: string;
  setTaskActive(active: boolean): void;
  setParentTurnActive(active: boolean): void;
}

async function managerSetup(reply: Parameters<typeof openAiFixture>[0],
  overrides: { maxActive?: number; askTimeoutMs?: number; storage?: boolean; idleRecycleMs?: number } = {}): Promise<Harness> {
  const fixture = await openAiFixture(reply);
  cleanup.push(fixture.close);
  const storageDirectory = await mkdtemp(join(tmpdir(), 'cloudhelm-agents-'));
  cleanup.push(() => rm(storageDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const events: AppEvent[] = [];
  let taskActive = true;
  let parentTurnActive = false;
  const manager = new LocalAgentManager({
    taskId: 'task-1',
    storageDirectory: () => overrides.storage === false ? undefined : storageDirectory,
    profile: () => ({ provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'key-only-in-memory', baseUrl: fixture.baseUrl }),
    reserve: () => {},
    assertTaskActive: () => {
      if (!taskActive) throw new Error('Task is paused');
    },
    hostExists: (hostId) => hostId === 'host-1',
    localScopes: () => [],
    downloadDirectory: () => overrides.storage === false ? undefined : join(storageDirectory, 'downloads'),
    resources: () => ({ mcpServers: [], skills: [] }),
    event: (event) => { events.push(structuredClone(event)); },
    parentTurnActive: () => parentTurnActive,
    ...(overrides.idleRecycleMs !== undefined ? { idleRecycleMs: overrides.idleRecycleMs } : {}),
    ...(overrides.maxActive !== undefined ? { maxActive: overrides.maxActive } : {}),
    ...(overrides.askTimeoutMs !== undefined ? { askTimeoutMs: overrides.askTimeoutMs } : {})
  });
  cleanup.push(() => manager.shutdown());
  return { manager, fixture, events, storageDirectory,
    setTaskActive: (active: boolean) => { taskActive = active; },
    setParentTurnActive: (active: boolean) => { parentTurnActive = active; } };
}

function latestRecord(events: AppEvent[], agentId: string): SubagentAgentRecord | undefined {
  const records = events.filter((event): event is Extract<AppEvent, { type: 'subagent-agent' }> =>
    event.type === 'subagent-agent' && event.value.agentId === agentId);
  return records.at(-1)?.value;
}

function actionEvents(events: AppEvent[], agentId: string): SubagentActionEvent[] {
  return events.filter((event): event is Extract<AppEvent, { type: 'subagent-action' }> =>
    event.type === 'subagent-action' && event.value.agentId === agentId).map((event) => event.value);
}

function systemInstructions(request: Awaited<ReturnType<typeof openAiFixture>>['requests'][number]): string {
  return request.messages.filter((message) => ['system', 'developer'].includes(message.role))
    .map(fixtureMessageText).join('\n');
}

function toolResult(request: Awaited<ReturnType<typeof openAiFixture>>['requests'][number], toolCallId: string): string {
  const message = request.messages.find((candidate) => candidate.role === 'tool' && candidate.tool_call_id === toolCallId);
  return message ? fixtureMessageText(message) : '';
}

describe('local agent manager', () => {
  it('spawns, delivers the briefing and settles the receipt long before the wait deadline', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '完成。' };
    });
    const { agentId } = f.manager.spawn({ briefing: '调研本地环境。', kind: 'research' });
    expect(agentId).toMatch(/^sa-/u);
    expect(latestRecord(f.events, agentId)?.status).toBe('running');
    const startedAt = Date.now();
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    expect(outcome).toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
    expect(systemInstructions(f.fixture.requests[0]!)).toContain('本地子代理');
    expect(f.fixture.requests[0]!.messages.some((message) => fixtureMessageText(message).includes('调研本地环境。'))).toBe(true);
    expect(f.manager.drainJobEvents()).toEqual([{ agentId, event: 'subagent finished' }]);
  });

  it('returns done immediately for an already settled agent and later refusals stay consistent', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '完成。' };
    });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await f.manager.wait(agentId, 20_000);
    const startedAt = Date.now();
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(outcome).toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
    await expect(f.manager.send(agentId, '再来')).rejects.toThrow('子代理已完成，不接受新指令');
    f.manager.kill(agentId);
    expect(latestRecord(f.events, agentId)?.status).toBe('done');
  });

  it('kill settles the ledger while the subagent keeps running; the late receipt is discarded', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanup.push(release);
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }], afterReasoning: () => held };
      return { text: '完成。' };
    });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(f.fixture.requests).toHaveLength(1), { timeout: 5000 });
    f.manager.kill(agentId);
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toEqual({ status: 'killed' });
    release();
    // abort cancels the in-flight stream: no further model request happens.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(f.fixture.requests).toHaveLength(1);
    const record = latestRecord(f.events, agentId);
    expect(record?.status).toBe('killed');
    expect(record?.receipt).toBeUndefined();
    expect(f.manager.commitReceipt(agentId, structuredClone(RESEARCH_RECEIPT))).toEqual({ accepted: false, reason: '子代理已终止，收据不再受理' });
  });

  it('reports the latest mirrored action on wait timeout, then settles idle', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanup.push(release);
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'b1', name: 'bash', arguments: { command: 'echo hi' } }] };
      return { text: '完成。', afterReasoning: () => held };
    });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(actionEvents(f.events, agentId).length).toBeGreaterThan(0), { timeout: 5000 });
    const outcome = await f.manager.wait(agentId, 150);
    expect(outcome.status).toBe('running');
    if (outcome.status === 'running') {
      expect(outcome.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(outcome.latestAction?.text).toBe('echo hi');
    }
    release();
    const settled = await f.manager.wait(agentId, 20_000);
    expect(settled).toEqual({ status: 'idle' });
  });

  it('routes a subagent question to the ledger, answers it and closes the receipt loop', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'q1', name: 'ask_main', arguments: { question: '使用方案A还是方案B？', options: ['方案A', '方案B'] } }] };
      if (request === 2) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '完成。' };
    });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('needs_input'), { timeout: 5000 });
    const pending = latestRecord(f.events, agentId);
    expect(pending?.pendingQuestion).toMatchObject({ question: '使用方案A还是方案B？', options: ['方案A', '方案B'] });
    expect(f.manager.drainJobEvents()).toEqual([{ agentId, event: 'subagent needs input' }]);
    expect(f.manager.answer({ agentId, answer: '方案A' })).toBe('answered');
    expect(() => f.manager.answer({ agentId, answer: '再说一次' })).toThrow('该提问已被回答');
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('running'), { timeout: 5000 });
    expect(latestRecord(f.events, agentId)?.pendingQuestion).toBeUndefined();
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
    expect(toolResult(f.fixture.requests[1]!, 'q1')).toContain('方案A');
    const mirrors = actionEvents(f.events, agentId).filter((action) => action.kind === 'request');
    expect(mirrors.map((action) => action.text)).toEqual(['使用方案A还是方案B？', 'ask_main 回答：方案A']);
    expect(() => f.manager.answer({ agentId, answer: '再说一次' })).toThrow('子代理已完成，无需回答');
  });

  it('returns needs_input from wait without blocking', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'q1', name: 'ask_main', arguments: { question: '继续吗？' } }] };
      return { text: '完成。' };
    });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('needs_input'), { timeout: 5000 });
    const startedAt = Date.now();
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(outcome).toEqual({ status: 'needs_input', question: '继续吗？' });
  });

  it('resolves an unanswered question by timeout, clears the ledger and self-decides', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanup.push(release);
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'q1', name: 'ask_main', arguments: { question: '继续吗？' } }] };
      return { text: '收到，自行决策。', afterReasoning: () => held };
    }, { askTimeoutMs: 100 });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('needs_input'), { timeout: 5000 });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('running'), { timeout: 5000 });
    const record = latestRecord(f.events, agentId);
    expect(record?.pendingQuestion).toBeUndefined();
    await vi.waitFor(() => expect(f.fixture.requests.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
    expect(toolResult(f.fixture.requests[1]!, 'q1')).toContain('alternatives');
    expect(() => f.manager.answer({ agentId, answer: '继续' })).toThrow('提问已超时自决，无需回答');
    await expect(f.manager.send(agentId, '继续')).rejects.toThrow('问题已超时自决，子代理正在处理');
    release();
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toEqual({ status: 'idle' });
  });

  it('keeps the ledger authoritative while the parent task pauses; the continuation fails visibly', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'q1', name: 'ask_main', arguments: { question: '继续吗？' } }] };
      return { text: '完成。' };
    });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('needs_input'), { timeout: 5000 });
    f.setTaskActive(false);
    expect(f.manager.answer({ agentId, answer: '继续' })).toBe('answered');
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('failed'), { timeout: 5000 });
    const record = latestRecord(f.events, agentId);
    expect(record?.error).toBeTruthy();
    expect(record?.receipt).toBeUndefined();
    expect(await f.manager.wait(agentId, 100)).toMatchObject({ status: 'failed' });
  });

  it('redacts the ask mirror while the ledger keeps the raw question', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'q1', name: 'ask_main', arguments: { question: '数据库密码是 password=hunter2 吗？' } }] };
      return { text: '完成。' };
    });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('needs_input'), { timeout: 5000 });
    expect(latestRecord(f.events, agentId)?.pendingQuestion?.question).toContain('hunter2');
    const mirrors = actionEvents(f.events, agentId);
    expect(mirrors).toHaveLength(1);
    expect(mirrors[0]!.text).toContain('password=[REDACTED]');
    expect(mirrors[0]!.text).not.toContain('hunter2');
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toMatchObject({ status: 'needs_input', question: '数据库密码是 password=hunter2 吗？' });
    expect(f.manager.answer({ agentId, answer: '否' })).toBe('answered');
  });

  it('rejects credential-bearing and malformed messages from the main side', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'q1', name: 'ask_main', arguments: { question: '继续吗？' } }] };
      return { text: '完成。' };
    });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('needs_input'), { timeout: 5000 });
    expect(() => f.manager.answer({ agentId, answer: '密码是 password=hunter2' })).toThrow('回答无效或包含敏感信息');
    expect(latestRecord(f.events, agentId)?.status).toBe('needs_input');
    expect(f.manager.answer({ agentId, answer: '继续' })).toBe('answered');
  });

  it('forwards subagent skill proposals into the human-reviewed draft pipeline', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'p1', name: 'propose_skill', arguments: {
        id: 'backup-audit', description: '备份目录审计流程', body: '按日期分桶清点，再逐类核对。' } }] };
      if (request === 2) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '完成。' };
    });
    const { agentId } = f.manager.spawn({ briefing: '清点备份目录并沉淀审计流程。', kind: 'research' });
    await vi.waitFor(() => {
      const proposal = f.events.find((event): event is Extract<AppEvent, { type: 'skill-draft-proposed' }> =>
        event.type === 'skill-draft-proposed');
      expect(proposal).toMatchObject({ taskId: 'task-1', draft: { id: 'backup-audit', description: '备份目录审计流程' } });
    }, { timeout: 5000 });
    // The proposal rides the same human-reviewed channel the main agent uses.
    const tools = f.fixture.requests[0]!.tools ?? [];
    expect(tools.map((tool) => tool.function.name)).toContain('propose_skill');
    expect(tools.find((tool) => tool.function.name === 'propose_skill')?.function.description).toContain('后续任务会自动采用');
    // The proposal event fires while the tool result is still being processed;
    // the follow-up request only reaches the fixture afterwards.
    await vi.waitFor(() => expect(f.fixture.requests.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
    expect(toolResult(f.fixture.requests[1]!, 'p1')).toContain('技能尚未发布');
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
  });

  it('restores persisted records: live states become interrupted and terminal states survive verbatim', async () => {
    const f = await managerSetup(async () => ({ text: '完成。' }));
    f.manager.restore([
      { agentId: 'sa-live', taskId: 'task-1', briefing: 'b', targetHostId: '', kind: 'research', status: 'running', createdAt: 1 },
      { agentId: 'sa-ask', taskId: 'task-1', briefing: 'b', targetHostId: '', kind: 'prepare', status: 'needs_input', createdAt: 1,
        pendingQuestion: { question: '继续吗？', askedAt: 2 } },
      { agentId: 'sa-done', taskId: 'task-1', briefing: 'b', targetHostId: '', kind: 'research', status: 'done', createdAt: 1,
        finishedAt: 3, receipt: structuredClone(RESEARCH_RECEIPT) },
      { agentId: 'sa-foreign', taskId: 'task-2', briefing: 'b', targetHostId: '', kind: 'research', status: 'running', createdAt: 1 }
    ]);
    const records = f.manager.records().sort((a, b) => a.agentId.localeCompare(b.agentId));
    expect(records.map((record) => [record.agentId, record.status])).toEqual([
      ['sa-ask', 'interrupted'], ['sa-done', 'done'], ['sa-live', 'interrupted']
    ]);
    expect(records.find((record) => record.agentId === 'sa-done')?.receipt).toEqual(RESEARCH_RECEIPT);
    await expect(f.manager.send('sa-live', '继续')).rejects.toThrow('子代理已中断，不接受新指令');
    expect(() => f.manager.answer({ agentId: 'sa-ask', answer: '继续' })).toThrow('子代理已中断，无需回答');
    await expect(f.manager.wait('sa-done', 100)).resolves.toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
  });

  it('enforces the active limit and validates spawn input before creating anything', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '完成。' };
    }, { maxActive: 1 });
    const { agentId } = f.manager.spawn({ briefing: '第一个简报。' });
    expect(f.manager.canSpawn()).toBe(false);
    expect(() => f.manager.spawn({ briefing: '第二个简报。' })).toThrow('活跃子代理已达上限（1）');
    expect(() => f.manager.spawn({ briefing: '' })).toThrow('子代理简报不能为空');
    expect(() => f.manager.spawn({ briefing: `${'x'.repeat(LOCAL_AGENT_BRIEFING_MAX + 1)}` })).toThrow('字符上限');
    expect(() => f.manager.spawn({ briefing: '密码是 password=hunter2' })).toThrow('子代理简报无效或包含敏感信息');
    expect(() => f.manager.spawn({ briefing: '简报。', targetHostId: 'host-x' })).toThrow('目标主机不在本对话内');
    await f.manager.wait(agentId, 20_000);

    const bare = await managerSetup(async () => ({ text: '完成。' }), { storage: false });
    expect(bare.manager.canSpawn()).toBe(false);
    expect(() => bare.manager.spawn({ briefing: '简报。' })).toThrow('任务未启用本地存储');
  });

  it('stamps a pure single-step read spawn as singleReadLookup in the durable record', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'r1', name: 'read', arguments: { path: notePath } }] };
      return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
    });
    const notePath = join(f.storageDirectory, 'usage-note.txt');
    await writeFile(notePath, '单步读取内容');
    const { agentId } = f.manager.spawn({ briefing: '读取说明文件。', kind: 'research' });
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
    expect(latestRecord(f.events, agentId)?.usage).toEqual({ builtinActions: 1, pushActions: 0, askActions: 0, singleReadLookup: true });
    expect(actionEvents(f.events, agentId)[0]).toMatchObject({ kind: 'command', tool: 'read' });
  });

  it('writes a parallel per-agent actions.jsonl replay journal for every mirrored action', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'b1', name: 'bash', arguments: { command: 'echo 回放' } }] };
      return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
    });
    const { agentId } = f.manager.spawn({ briefing: '执行命令并留痕。', kind: 'research' });
    expect(await f.manager.wait(agentId, 20_000)).toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
    const journal = join(f.storageDirectory, 'subagents', agentId, 'actions.jsonl');
    await vi.waitFor(async () => {
      const lines = (await readFile(journal, 'utf8')).trim().split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(2);
    }, { timeout: 5000 });
    const entries = (await readFile(journal, 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries.every((entry) => entry['action'] === 'subagent.action' && entry['taskId'] === 'task-1'
      && entry['actor'] === 'ai')).toBe(true);
    expect(entries.map((entry) => entry['seq'])).toEqual(entries.map((_, index) => index + 1));
    expect(entries[0]).toMatchObject({ label: 'bash', params: { agentId, kind: 'command', tool: 'bash', phase: 'start', text: 'echo 回放' }, outcome: { status: 'start' } });
    expect(entries[1]).toMatchObject({ label: 'bash', params: { agentId, kind: 'command', tool: 'bash', phase: 'end', text: 'echo 回放' }, outcome: { status: 'ok' } });
  });

  it('does not stamp singleReadLookup for shell-driven or ask-driven spawns', async () => {
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'b1', name: 'bash', arguments: { command: 'echo 单步' } }] };
      return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
    });
    const { agentId } = f.manager.spawn({ briefing: '执行单条命令。', kind: 'research' });
    await f.manager.wait(agentId, 20_000);
    expect(latestRecord(f.events, agentId)?.usage).toEqual({ builtinActions: 1, pushActions: 0, askActions: 0, singleReadLookup: false });
    expect(actionEvents(f.events, agentId)[0]).toMatchObject({ tool: 'bash' });

    let askRequest = 0;
    const g = await managerSetup(async () => {
      askRequest += 1;
      if (askRequest === 1) return { calls: [{ id: 'r1', name: 'read', arguments: { path: askNotePath } }] };
      if (askRequest === 2) return { calls: [{ id: 'q1', name: 'ask_main', arguments: { question: '继续吗？' } }] };
      return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
    });
    const askNotePath = join(g.storageDirectory, 'ask-note.txt');
    await writeFile(askNotePath, '读取后提问');
    const { agentId: askAgentId } = g.manager.spawn({ briefing: '读取后询问。', kind: 'research' });
    await vi.waitFor(() => expect(latestRecord(g.events, askAgentId)?.status).toBe('needs_input'), { timeout: 5000 });
    expect(g.manager.answer({ agentId: askAgentId, answer: '继续' })).toBe('answered');
    await g.manager.wait(askAgentId, 20_000);
    expect(latestRecord(g.events, askAgentId)?.usage).toMatchObject({ builtinActions: 1, askActions: 2, singleReadLookup: false });
  });

  it('stamps the usage counters when a spawn is killed mid-run', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanup.push(release);
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'b1', name: 'bash', arguments: { command: 'echo 准备' } }] };
      return { text: '继续。', afterReasoning: () => held };
    });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(actionEvents(f.events, agentId).length).toBeGreaterThan(0), { timeout: 5000 });
    f.manager.kill(agentId);
    expect(await f.manager.wait(agentId, 20_000)).toEqual({ status: 'killed' });
    // The bash execution never settled before the kill: zero counted actions.
    expect(latestRecord(f.events, agentId)?.usage).toEqual({ builtinActions: 0, pushActions: 0, askActions: 0, singleReadLookup: false });
    release();
  });

  it('recycles an idle agent after the idle window and settles it as recycled', async () => {
    const f = await managerSetup(async () => ({ text: '完成。' }), { idleRecycleMs: 150 });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('idle'), { timeout: 5000 });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('recycled'), { timeout: 5000 });
    const record = latestRecord(f.events, agentId);
    expect(record?.finishedAt).toBeDefined();
    expect(record?.usage).toEqual({ builtinActions: 0, pushActions: 0, askActions: 0, singleReadLookup: false });
    expect(await f.manager.wait(agentId, 1000)).toEqual({ status: 'recycled' });
    await expect(f.manager.send(agentId, '继续')).rejects.toThrow('子代理已回收，不接受新指令');
  });

  it('defers the idle recycle while the parent turn is still active, then recycles once it ends', async () => {
    const f = await managerSetup(async () => ({ text: '完成。' }), { idleRecycleMs: 150 });
    f.setParentTurnActive(true);
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('idle'), { timeout: 5000 });
    // Several recycle deadlines pass while the parent turn stays active.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(latestRecord(f.events, agentId)?.status).toBe('idle');
    f.setParentTurnActive(false);
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('recycled'), { timeout: 5000 });
  });

  it('never arms the idle recycle against a needs_input agent', async () => {
    const f = await managerSetup(async () => ({ calls: [{ id: 'q1', name: 'ask_main', arguments: { question: '继续吗？' } }] }),
      { idleRecycleMs: 150, askTimeoutMs: 120_000 });
    const { agentId } = f.manager.spawn({ briefing: '简报。' });
    await vi.waitFor(() => expect(latestRecord(f.events, agentId)?.status).toBe('needs_input'), { timeout: 5000 });
    // A pending question keeps the agent out of the idle recycle window.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(latestRecord(f.events, agentId)?.status).toBe('needs_input');
    expect(await f.manager.wait(agentId, 100)).toEqual({ status: 'needs_input', question: '继续吗？' });
  });

  it('shutdown interrupts live agents and keeps settled receipts verbatim', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanup.push(release);
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '继续。', afterReasoning: () => held };
    });
    const settled = f.manager.spawn({ briefing: '第一个，完成。' });
    await f.manager.wait(settled.agentId, 20_000);
    const live = f.manager.spawn({ briefing: '第二个，挂起。' });
    await vi.waitFor(() => expect(f.fixture.requests.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
    f.manager.shutdown();
    expect(latestRecord(f.events, settled.agentId)?.status).toBe('done');
    expect(latestRecord(f.events, settled.agentId)?.receipt).toEqual(RESEARCH_RECEIPT);
    expect(await f.manager.wait(live.agentId, 1000)).toEqual({ status: 'interrupted' });
    expect(latestRecord(f.events, live.agentId)?.usage).toEqual({ builtinActions: 0, pushActions: 0, askActions: 0, singleReadLookup: false });
    release();
  });
});
