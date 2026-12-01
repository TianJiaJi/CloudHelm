import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { TerminalManager } from '@cloudhelm/application';
import type { AppEvent, SubagentReceipt } from '@cloudhelm/contracts';
import type { TaskView } from '@cloudhelm/contracts';
import { TaskRunner } from './task-runner-fixture.js';
import { LocalAgentManager } from '../../../apps/desktop/src/worker/local-agent-manager.js';
import { fixtureMessageText, openAiFixture, type FixtureRequest, type FixtureResponse } from '../../adapters/pi-session-fixture.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const RESEARCH_RECEIPT: SubagentReceipt = { kind: 'research', conclusion: '构建脚本调研完成', evidence: ['e1'], alternatives: ['a1'], validity: '适用于本机' };
const SPAWN_RESULT = /子代理已创建：(sa-[0-9a-f-]{36})/u;

function systemOf(request: FixtureRequest): string {
  return request.messages.filter((message) => ['system', 'developer'].includes(message.role)).map(fixtureMessageText).join('\n');
}

function resultOf(request: FixtureRequest, toolCallId: string): string {
  const message = request.messages.find((candidate) => candidate.role === 'tool' && candidate.tool_call_id === toolCallId);
  return message ? fixtureMessageText(message) : '';
}

it('walks the orchestration ladder: three timeouts, status diagnosis, kill and respawn with corrected context', async () => {
  let mainCount = 0, subCount = 0;
  let stalledId = '', respawnedId = '';
  const fixture = await openAiFixture(async (request): Promise<FixtureResponse> => {
    if (request.tools?.some((tool) => tool.function.name === 'submit_handoff')) {
      subCount += 1;
      // The first subagent stalls mid-turn: its model request never answers, so
      // delegate_wait can only time out with a stalled latestAction.
      if (subCount === 1) return new Promise<FixtureResponse>(() => {});
      if (subCount === 2) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '已收口。' };
    }
    mainCount += 1;
    if (mainCount === 1) return { calls: [{ id: 's1', name: 'delegate_spawn',
      arguments: { briefing: '调研本地构建脚本。', kind: 'research' } }] };
    if (mainCount === 2) {
      stalledId = SPAWN_RESULT.exec(resultOf(request, 's1'))![1]!;
      return { calls: [{ id: 'w1', name: 'delegate_wait', arguments: { agentId: stalledId, timeoutSeconds: 1 } }] };
    }
    if (mainCount <= 4) return { calls: [{ id: `w${mainCount - 1}`, name: 'delegate_wait',
      arguments: { agentId: stalledId, timeoutSeconds: 1 } }] };
    if (mainCount === 5) return { calls: [{ id: 'st1', name: 'delegate_status', arguments: { agentId: stalledId } }] };
    if (mainCount === 6) return { calls: [{ id: 'k1', name: 'delegate_kill', arguments: { agentId: stalledId } }] };
    if (mainCount === 7) return { calls: [{ id: 's2', name: 'delegate_spawn',
      arguments: { briefing: '重启调研：以只读方式重新调研本地构建脚本。', kind: 'research' } }] };
    if (mainCount === 8) {
      respawnedId = SPAWN_RESULT.exec(resultOf(request, 's2'))![1]!;
      expect(respawnedId).not.toBe(stalledId);
      return { calls: [{ id: 'w4', name: 'delegate_wait', arguments: { agentId: respawnedId, timeoutSeconds: 60 } }] };
    }
    return { text: '子代理链路核验完成。' };
  });
  cleanup.push(fixture.close);
  const root = await mkdtemp(join(tmpdir(), 'cloudhelm-orchestration-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const task: TaskView = { id: 'orchestration', goal: '编排子代理完成本地构建脚本调研。', hostIds: [], localScopes: [], modelId: 'fixture',
    status: 'draft', requestCount: 0, requestLimit: 100, createdAt: 1, updatedAt: 1 };
  const terminal = new TerminalManager({ data() {}, state() {} });
  const open = vi.fn(async (): Promise<string> => { throw new Error('No SSH authorized'); });
  const runner = new TaskRunner(task, [], { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'synthetic', baseUrl: fixture.baseUrl },
    [], terminal, terminal, open, { event() {}, requestApproval: vi.fn(async () => false), cancelApproval() {}, diagnostic() {} },
    undefined, undefined, { directory: root, id: task.id, restore: false });
  await runner.start();
  expect(task.status).toBe('answered');
  const mainRequests = fixture.requests.filter((request) => request.tools?.some((tool) => tool.function.name === 'delegate_spawn'));
  const subRequests = fixture.requests.filter((request) => request.tools?.some((tool) => tool.function.name === 'submit_handoff'));
  expect(mainRequests).toHaveLength(9);
  expect(subRequests).toHaveLength(3);
  // The orchestration discipline rides in the main agent system prompt.
  const system = systemOf(mainRequests[0]!);
  expect(system).toContain('# Subagents');
  expect(system).toContain('after three consecutive timeouts');
  expect(system).toContain('After six consecutive timeouts');
  expect(system).toContain('delegate_status snapshots serve diagnosis');
  expect(system).toContain('"delegate_spawn":true');
  expect(system).toContain('"delegate_wait":true');
  // Three timeout results, a status diagnosis, a kill and a respawned receipt.
  expect(resultOf(mainRequests[2]!, 'w1')).toContain('等待超时');
  expect(resultOf(mainRequests[3]!, 'w2')).toContain('等待超时');
  expect(resultOf(mainRequests[4]!, 'w3')).toContain('等待超时');
  expect(resultOf(mainRequests[5]!, 'st1')).toContain('"status": "running"');
  expect(resultOf(mainRequests[6]!, 'k1')).toContain('终止信号已发送');
  const settled = resultOf(mainRequests[8]!, 'w4');
  expect(settled).toContain('子代理已完成');
  expect(settled).toContain(RESEARCH_RECEIPT.conclusion);
  // The corrected briefing reached the respawned subagent; the stalled one never settled a receipt.
  expect(fixtureMessageText(subRequests[0]!.messages.find((message) => message.role === 'user')!)).toContain('调研本地构建脚本。');
  expect(fixtureMessageText(subRequests[1]!.messages.find((message) => message.role === 'user')!)).toContain('只读方式');
});

it('asks before an irreversible step on an ambiguous briefing and records the adjudicated choice', async () => {
  const receipt: SubagentReceipt = { kind: 'research', conclusion: '仅清点：备份目录共 3 个过期文件。',
    evidence: ['清单已核'], alternatives: ['用户裁定仅清点不删除，未执行删除'], validity: '适用于当前目录' };
  let request = 0;
  const fixture = await openAiFixture(async () => {
    request += 1;
    if (request === 1) return { calls: [{ id: 'q1', name: 'ask_main',
      arguments: { question: '旧备份目录是否可以整目录删除？', options: ['可以删除', '仅清点不删除'] } }] };
    if (request === 2) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(receipt) }] };
    return { text: '已收口。' };
  });
  cleanup.push(fixture.close);
  const storageDirectory = await mkdtemp(join(tmpdir(), 'cloudhelm-ask-first-'));
  cleanup.push(() => rm(storageDirectory, { recursive: true, force: true }));
  const events: AppEvent[] = [];
  const manager = new LocalAgentManager({
    taskId: 'task-1',
    storageDirectory: () => storageDirectory,
    profile: () => ({ provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'key-only-in-memory', baseUrl: fixture.baseUrl }),
    reserve: () => {},
    assertTaskActive: () => {},
    hostExists: () => false,
    localScopes: () => [],
    downloadDirectory: () => join(storageDirectory, 'downloads'),
    resources: () => ({ mcpServers: [], skills: [] }),
    event: (event) => { events.push(structuredClone(event)); },
    parentTurnActive: () => false
  });
  cleanup.push(() => manager.shutdown());
  const { agentId } = manager.spawn({ briefing: '清理备份目录中的过期旧文件，必要时可删除整个目录。', kind: 'research' });
  await vi.waitFor(() => {
    const record = events.filter((event): event is Extract<AppEvent, { type: 'subagent-agent' }> =>
      event.type === 'subagent-agent' && event.value.agentId === agentId).at(-1)?.value;
    expect(record?.status).toBe('needs_input');
  }, { timeout: 5000 });
  // The ask_main discipline and the D7 slots ride in the subagent system prompt.
  const system = systemOf(fixture.requests[0]!);
  expect(system).toContain('必须问：不可逆操作前的确认');
  expect(system).toContain('不该问：能自行验证的');
  expect(system).toContain('同时最多 1 个挂起问题');
  expect(system).toContain('唯一受控的远端影响通道');
  expect(system).toContain(join(storageDirectory, 'downloads'));
  // The adjudicated answer flows back and the receipt records the choice.
  expect(manager.answer({ agentId, answer: '仅清点不删除' })).toBe('answered');
  const outcome = await manager.wait(agentId, 20_000);
  expect(outcome).toEqual({ status: 'done', receipt });
  expect(resultOf(fixture.requests[1]!, 'q1')).toContain('仅清点不删除');
});
