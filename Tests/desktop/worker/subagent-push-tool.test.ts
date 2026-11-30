import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OperationExecutor, OperationScope, ProposedOperation } from '@cloudhelm/core';
import type { SafetyGate } from '@cloudhelm/application';
import type { AppEvent, SubagentActionEvent, SubagentReceipt } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { LocalAgentManager } from '../../../apps/desktop/src/worker/local-agent-manager.js';
import type { StreamingUploadResult } from '../../../apps/desktop/src/worker/sftp-streaming-upload.js';
import {
  createSubagentPushTool, type SubagentPushChannel, type SubagentPushContext,
  type SubagentPushFeedback, type SubagentPushReceipt, type SubagentPushUploadOptions
} from '../../../apps/desktop/src/worker/subagent-push-tool.js';
import { fixtureMessageText, openAiFixture } from '../../adapters/pi-session-fixture.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const RESEARCH_RECEIPT: SubagentReceipt = { kind: 'research', conclusion: '结论明确', evidence: ['e1'], alternatives: ['a1'], validity: '适用于测试' };
const RECEIPT_MARKER = '推送收据：';

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

async function artifactsDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cloudhelm-push-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const artifacts = path.join(root, 'artifacts');
  await mkdir(artifacts, { recursive: true });
  return artifacts;
}

function receiptOf(result: Awaited<ReturnType<ReturnType<typeof createSubagentPushTool>['execute']>>): SubagentPushReceipt {
  const text = result.content[0]!.text;
  const start = text.indexOf(RECEIPT_MARKER);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = text.indexOf('\n', start);
  return JSON.parse(text.slice(start + RECEIPT_MARKER.length, end === -1 ? undefined : end));
}

interface PushHarness {
  tool: ReturnType<typeof createSubagentPushTool>;
  uploads: Array<{ hostId: string; options: SubagentPushUploadOptions }>;
  operations: ProposedOperation[];
  labels: string[];
  denied: Map<string, number>;
  actions: Array<{ text: string; isError?: boolean }>;
  executor?: OperationExecutor;
  uploadResult: StreamingUploadResult | ((options: SubagentPushUploadOptions) => Promise<StreamingUploadResult>);
  feedback: SubagentPushFeedback | ((operation: ProposedOperation, signal?: AbortSignal) => Promise<SubagentPushFeedback>);
}

/** Tool-level harness: every channel is a recording fake; the default
 * feedback executes the captured executor so the streamed result surfaces. */
function toolHarness(artifacts: string): PushHarness {
  const harness: PushHarness = { tool: undefined!, uploads: [], operations: [], labels: [], denied: new Map(), actions: [],
    uploadResult: { status: 'uploaded', bytes: 0, sha256: '' }, feedback: undefined! };
  harness.feedback = async (operation, signal) => {
    const result = await harness.executor!.execute(operation, 'fingerprint', signal, {});
    return { result, isError: result.status !== 'succeeded', content: [{ type: 'text', text: result.stdoutTail }] };
  };
  const hosts: RuntimeHost[] = [{ id: 'host-1', label: 'Host One', username: 'admin' } as RuntimeHost];
  const deps: SubagentPushChannel = {
    upload: async (hostId, options) => {
      harness.uploads.push({ hostId, options });
      return typeof harness.uploadResult === 'function' ? harness.uploadResult(options) : harness.uploadResult;
    },
    ensureTerminal: async (hostId) => `term-${hostId}`,
    scope: (host, terminalId, cwd) => ({ taskId: 'task-1', goal: '测试', hostId: host.id, cwd, runAs: host.username, loginAs: host.username,
      terminalId, terminalGeneration: 1, policyRevision: 1, allowedWorkingRoots: [], protectedPaths: [] } as OperationScope),
    runOperation: async (gate, operation, signal, label) => {
      harness.operations.push(operation);
      harness.labels.push(label);
      return typeof harness.feedback === 'function' ? await harness.feedback(operation, signal) : harness.feedback;
    },
    createGate: (executor) => { harness.executor = executor; return {} as SafetyGate; },
    hostOf: (hostId) => hosts.find((host) => host.id === hostId)
  };
  const context: SubagentPushContext = {
    agentId: 'sa-tool', taskId: 'task-1', targetHostId: 'host-1', artifactsDirectory: artifacts,
    noteDenied: (artifactPath) => { harness.denied.set(artifactPath, (harness.denied.get(artifactPath) ?? 0) + 1); },
    deniedCount: (artifactPath) => harness.denied.get(artifactPath) ?? 0,
    action: (text, isError) => { harness.actions.push({ text, isError }); }
  };
  harness.tool = createSubagentPushTool(deps, context);
  return harness;
}

describe('subagent push tool', () => {
  it('pushes an artifact through the gate and returns an uploaded receipt', async () => {
    const artifacts = await artifactsDirectory();
    await writeFile(path.join(artifacts, 'report.md'), '备货产物内容');
    const digest = sha256('备货产物内容');
    const harness = toolHarness(artifacts);
    harness.uploadResult = { status: 'uploaded', bytes: Buffer.byteLength('备货产物内容'), sha256: digest };
    const result = await harness.tool.execute('call-1', { artifactPath: 'report.md', remotePath: '/srv/deploy/report.md' });
    expect(result.isError).toBeFalsy();
    expect(receiptOf(result)).toEqual({ status: 'uploaded', artifactPath: 'report.md', remotePath: '/srv/deploy/report.md',
      bytes: Buffer.byteLength('备货产物内容'), sha256: digest });
    const operation = harness.operations[0]!;
    expect(operation.kind).toBe('upload');
    if (operation.kind === 'upload') {
      expect(operation.size).toBe(Buffer.byteLength('备货产物内容'));
      expect(operation.contentSha256).toBe(digest);
      expect(operation.delegationId).toBe('sa-tool');
      expect(operation.toolCallId).toBe('call-1');
      expect(operation.remotePath).toBe('/srv/deploy/report.md');
      expect(operation.localRoot).toBe(await realpath(artifacts));
      expect(operation.scope.hostId).toBe('host-1');
    }
    expect(harness.uploads).toHaveLength(1);
    expect(harness.uploads[0]!.hostId).toBe('host-1');
    expect(harness.uploads[0]!.options).toMatchObject({ directory: '/srv/deploy', name: 'report.md', expectedSha256: digest });
    expect(harness.uploads[0]!.options.beforeCommit()).toBe(true);
    expect(harness.labels[0]).toBe('Host One');
    expect(harness.actions.at(-1)).toMatchObject({ isError: false });
    expect(harness.actions.at(-1)!.text).toContain('push_artifact');
  });

  it('streams an 8 MiB artifact without any size ceiling', async () => {
    const artifacts = await artifactsDirectory();
    const content = Buffer.alloc(8 * 1024 * 1024, 7);
    await writeFile(path.join(artifacts, 'bundle.tar'), content);
    const digest = sha256(content);
    const harness = toolHarness(artifacts);
    harness.uploadResult = { status: 'uploaded', bytes: content.length, sha256: digest };
    const result = await harness.tool.execute('call-big', { artifactPath: 'bundle.tar', remotePath: '/srv/bundle.tar' });
    expect(result.isError).toBeFalsy();
    expect(receiptOf(result)).toMatchObject({ status: 'uploaded', bytes: 8 * 1024 * 1024, sha256: digest });
    const operation = harness.operations[0]!;
    expect(operation.kind === 'upload' && operation.size).toBe(8 * 1024 * 1024);
  });

  it('rejects artifact paths that resolve outside the artifacts directory', async () => {
    const artifacts = await artifactsDirectory();
    await writeFile(path.join(path.dirname(artifacts), 'outside.md'), 'x');
    await writeFile(path.join(artifacts, 'report.md'), 'inside');
    const harness = toolHarness(artifacts);
    const outside = await harness.tool.execute('c1', { artifactPath: '../outside.md', remotePath: '/srv/x' });
    expect(outside.isError).toBe(true);
    expect(outside.content[0]!.text).toContain('artifacts/');
    const absolute = await harness.tool.execute('c2', { artifactPath: path.join(path.dirname(artifacts), 'outside.md'), remotePath: '/srv/x' });
    expect(absolute.isError).toBe(true);
    const missing = await harness.tool.execute('c3', { artifactPath: 'no-such-file.md', remotePath: '/srv/x' });
    expect(missing.isError).toBe(true);
    expect(harness.operations).toHaveLength(0);
  });

  it('rejects invalid remote paths before proposing anything', async () => {
    const artifacts = await artifactsDirectory();
    await writeFile(path.join(artifacts, 'report.md'), 'x');
    const harness = toolHarness(artifacts);
    const relative = await harness.tool.execute('c1', { artifactPath: 'report.md', remotePath: 'srv/relative' });
    expect(relative.isError).toBe(true);
    expect(relative.content[0]!.text).toContain('绝对路径');
    const control = await harness.tool.execute('c2', { artifactPath: 'report.md', remotePath: '/srv/bad\u0007' });
    expect(control.isError).toBe(true);
    expect(harness.operations).toHaveLength(0);
  });

  it('maps an approval denial to a denied receipt and counts it', async () => {
    const artifacts = await artifactsDirectory();
    await writeFile(path.join(artifacts, 'report.md'), 'x');
    const digest = sha256('x');
    const harness = toolHarness(artifacts);
    harness.feedback = { isError: true, blockCode: 'human-denied', content: [{ type: 'text', text: 'User declined this operation' }] };
    const result = await harness.tool.execute('c1', { artifactPath: 'report.md', remotePath: '/srv/report.md' });
    expect(result.isError).toBe(true);
    expect(receiptOf(result)).toEqual({ status: 'denied', artifactPath: 'report.md', remotePath: '/srv/report.md',
      bytes: 1, sha256: digest });
    expect(harness.denied.get(await realpath(path.join(artifacts, 'report.md')))).toBe(1);
  });

  it('intercepts the third attempt for a twice-denied artifact and points to ask_main', async () => {
    const artifacts = await artifactsDirectory();
    const artifact = path.join(artifacts, 'report.md');
    await writeFile(artifact, 'x');
    const harness = toolHarness(artifacts);
    harness.denied.set(await realpath(artifact), 2);
    harness.feedback = { isError: true, blockCode: 'human-denied', content: [{ type: 'text', text: 'User declined this operation' }] };
    const result = await harness.tool.execute('c1', { artifactPath: 'report.md', remotePath: '/srv/report.md' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('ask_main');
    expect(receiptOf(result).status).toBe('denied');
    expect(harness.operations).toHaveLength(0);
  });

  it('maps existing targets, streamed hash divergence and unreadable artifacts to failure receipts', async () => {
    const artifacts = await artifactsDirectory();
    await writeFile(path.join(artifacts, 'report.md'), 'x');
    const digest = sha256('x');
    const harness = toolHarness(artifacts);
    harness.uploadResult = { status: 'exists', bytes: 0 };
    let result = await harness.tool.execute('c1', { artifactPath: 'report.md', remotePath: '/srv/report.md' });
    expect(result.isError).toBe(true);
    expect(receiptOf(result).status).toBe('exists');
    harness.uploadResult = { status: 'hash-mismatch', bytes: 1, sha256: '0'.repeat(64) };
    result = await harness.tool.execute('c2', { artifactPath: 'report.md', remotePath: '/srv/report.md' });
    expect(result.isError).toBe(true);
    expect(receiptOf(result)).toMatchObject({ status: 'failed', bytes: 1, sha256: digest });
    harness.uploadResult = { status: 'unconfirmed', bytes: 0 };
    result = await harness.tool.execute('c3', { artifactPath: 'report.md', remotePath: '/srv/report.md' });
    expect(result.isError).toBe(true);
    expect(receiptOf(result).status).toBe('failed');
    expect(harness.operations).toHaveLength(3);
  });

  it('fails closed when the spawn-bound host is no longer in the conversation', async () => {
    const artifacts = await artifactsDirectory();
    await writeFile(path.join(artifacts, 'report.md'), 'x');
    const harness = toolHarness(artifacts);
    const broken: SubagentPushContext = { agentId: 'sa-tool', taskId: 'task-1', targetHostId: 'host-9',
      artifactsDirectory: artifacts, noteDenied: () => {}, deniedCount: () => 0, action: () => {} };
    const tool = createSubagentPushTool({
      upload: harness.tool === undefined ? undefined! : async () => ({ status: 'uploaded', bytes: 0, sha256: '' }),
      ensureTerminal: async () => 'term', scope: () => ({}) as OperationScope,
      runOperation: async () => { throw new Error('unreachable'); },
      createGate: () => ({}) as SafetyGate, hostOf: () => undefined
    }, broken);
    const result = await tool.execute('c1', { artifactPath: 'report.md', remotePath: '/srv/report.md' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('不在本对话内');
  });
});

/** Manager-level integration: the push channel is a recording fake, the
 * session is the OpenAI-compatible fixture runtime. */
interface ManagerPushState {
  uploads: Array<{ hostId: string; options: SubagentPushUploadOptions }>;
  operations: ProposedOperation[];
  executor?: OperationExecutor;
  uploadResult: StreamingUploadResult;
  feedback(operation: ProposedOperation, signal?: AbortSignal): Promise<SubagentPushFeedback>;
  denials: number;
}

function managerPushState(): ManagerPushState {
  const state: ManagerPushState = { uploads: [], operations: [], executor: undefined,
    uploadResult: { status: 'uploaded', bytes: 0, sha256: '' }, denials: 0, feedback: undefined! };
  state.feedback = async (operation, signal) => {
    if (state.denials > 0) {
      state.denials -= 1;
      return { isError: true, blockCode: 'human-denied', content: [{ type: 'text', text: 'User declined this operation' }] };
    }
    const result = await state.executor!.execute(operation, 'fingerprint', signal, {});
    return { result, isError: result.status !== 'succeeded', content: [{ type: 'text', text: result.stdoutTail }] };
  };
  return state;
}

function pushChannel(state: ManagerPushState): SubagentPushChannel {
  const hosts: RuntimeHost[] = [{ id: 'host-1', label: 'Host One', username: 'admin' } as RuntimeHost];
  return {
    upload: async (hostId, options) => { state.uploads.push({ hostId, options }); return state.uploadResult; },
    ensureTerminal: async (hostId) => `term-${hostId}`,
    scope: (host, terminalId, cwd) => ({ taskId: 'task-1', goal: '测试', hostId: host.id, cwd, runAs: host.username, loginAs: host.username,
      terminalId, terminalGeneration: 1, policyRevision: 1, allowedWorkingRoots: [], protectedPaths: [] } as OperationScope),
    runOperation: async (gate, operation, signal, _label) => {
      state.operations.push(operation);
      return state.feedback(operation, signal);
    },
    createGate: (executor) => { state.executor = executor; return {} as SafetyGate; },
    hostOf: (hostId) => hosts.find((host) => host.id === hostId)
  };
}

async function managerSetup(reply: Parameters<typeof openAiFixture>[0],
  push: SubagentPushChannel): Promise<{ manager: LocalAgentManager; fixture: Awaited<ReturnType<typeof openAiFixture>>;
    events: AppEvent[]; storageDirectory: string }> {
  const fixture = await openAiFixture(reply);
  cleanup.push(fixture.close);
  const storageDirectory = await mkdtemp(path.join(tmpdir(), 'cloudhelm-agents-'));
  cleanup.push(() => rm(storageDirectory, { recursive: true, force: true }));
  const events: AppEvent[] = [];
  const manager = new LocalAgentManager({
    taskId: 'task-1',
    storageDirectory: () => storageDirectory,
    profile: () => ({ provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'key-only-in-memory', baseUrl: fixture.baseUrl }),
    reserve: () => {},
    assertTaskActive: () => {},
    hostExists: (hostId) => hostId === 'host-1',
    localScopes: () => [],
    downloadDirectory: () => undefined,
    resources: () => ({ mcpServers: [], skills: [] }),
    event: (event) => { events.push(structuredClone(event)); },
    parentTurnActive: () => false,
    push
  });
  cleanup.push(() => manager.shutdown());
  return { manager, fixture, events, storageDirectory };
}

function toolResultText(request: Awaited<ReturnType<typeof openAiFixture>>['requests'][number], toolCallId: string): string {
  const message = request.messages.find((candidate) => candidate.role === 'tool' && candidate.tool_call_id === toolCallId);
  return message ? fixtureMessageText(message) : '';
}

function actionEvents(events: AppEvent[], agentId: string): SubagentActionEvent[] {
  return events.filter((event): event is Extract<AppEvent, { type: 'subagent-action' }> =>
    event.type === 'subagent-action' && event.value.agentId === agentId).map((event) => event.value);
}

describe('local agent manager push integration', () => {
  it('injects push_artifact when the spawn binds a host and routes it through the gate', async () => {
    const content = '备货产物内容';
    const digest = sha256(content);
    const state = managerPushState();
    state.uploadResult = { status: 'uploaded', bytes: Buffer.byteLength(content), sha256: digest };
    let agentId = '';
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) {
        await mkdir(path.join(f2.storageDirectory, 'subagents', agentId, 'artifacts'), { recursive: true });
        await writeFile(path.join(f2.storageDirectory, 'subagents', agentId, 'artifacts', 'report.md'), content);
        return { calls: [{ id: 'p1', name: 'push_artifact', arguments: { artifactPath: 'report.md', remotePath: '/srv/deploy/report.md' } }] };
      }
      if (request === 2) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '完成。' };
    }, pushChannel(state));
    const f2 = f;
    ({ agentId } = f.manager.spawn({ briefing: '备货并推送报告。', targetHostId: 'host-1', kind: 'prepare' }));
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
    expect(state.operations).toHaveLength(1);
    const operation = state.operations[0]!;
    expect(operation.kind === 'upload' && operation.delegationId).toBe(agentId);
    expect(state.uploads[0]).toMatchObject({ hostId: 'host-1' });
    expect(state.uploads[0]!.options).toMatchObject({ directory: '/srv/deploy', name: 'report.md', expectedSha256: digest });
    const pushed = toolResultText(f.fixture.requests[1]!, 'p1');
    expect(pushed).toContain('"status":"uploaded"');
    expect(pushed).toContain(digest);
    const mirrors = actionEvents(f.events, agentId).filter((action) => action.kind === 'push');
    expect(mirrors.length).toBeGreaterThanOrEqual(1);
    expect(mirrors.at(-1)).toMatchObject({ isError: false });
    expect(mirrors.at(-1)!.text).toContain('push_artifact');
  });

  it('intercepts the third denial after two human denials of the same artifact', async () => {
    const state = managerPushState();
    state.denials = 2;
    let agentId = '';
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request <= 3) {
        await mkdir(path.join(f.storageDirectory, 'subagents', agentId, 'artifacts'), { recursive: true });
        await writeFile(path.join(f.storageDirectory, 'subagents', agentId, 'artifacts', 'report.md'), 'x');
        return { calls: [{ id: `p${request}`, name: 'push_artifact', arguments: { artifactPath: 'report.md', remotePath: '/srv/report.md' } }] };
      }
      if (request === 4) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '完成。' };
    }, pushChannel(state));
    ({ agentId } = f.manager.spawn({ briefing: '推送报告。', targetHostId: 'host-1', kind: 'prepare' }));
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
    expect(state.operations).toHaveLength(2);
    expect(toolResultText(f.fixture.requests[1]!, 'p1')).toContain('"status":"denied"');
    expect(toolResultText(f.fixture.requests[2]!, 'p2')).toContain('"status":"denied"');
    const third = toolResultText(f.fixture.requests[3]!, 'p3');
    expect(third).toContain('"status":"denied"');
    expect(third).toContain('ask_main');
  });

  it('resets the denial accounting after an ask_main answer and completes the push', async () => {
    const content = '重试产物';
    const digest = sha256(content);
    const state = managerPushState();
    state.denials = 2;
    state.uploadResult = { status: 'uploaded', bytes: Buffer.byteLength(content), sha256: digest };
    let agentId = '';
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request <= 3) {
        await mkdir(path.join(f.storageDirectory, 'subagents', agentId, 'artifacts'), { recursive: true });
        await writeFile(path.join(f.storageDirectory, 'subagents', agentId, 'artifacts', 'report.md'), content);
        return { calls: [{ id: `p${request}`, name: 'push_artifact', arguments: { artifactPath: 'report.md', remotePath: '/srv/report.md' } }] };
      }
      if (request === 4) return { calls: [{ id: 'q1', name: 'ask_main', arguments: { question: '报告推送被拒两次，是否仍需推送？' } }] };
      if (request === 5) return { calls: [{ id: 'p4', name: 'push_artifact', arguments: { artifactPath: 'report.md', remotePath: '/srv/report.md' } }] };
      if (request === 6) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '完成。' };
    }, pushChannel(state));
    ({ agentId } = f.manager.spawn({ briefing: '推送报告。', targetHostId: 'host-1', kind: 'prepare' }));
    await vi.waitFor(() => {
      const record = f.events.filter((event): event is Extract<AppEvent, { type: 'subagent-agent' }> =>
        event.type === 'subagent-agent' && event.value.agentId === agentId).at(-1)?.value;
      expect(record?.status).toBe('needs_input');
    }, { timeout: 5000 });
    expect(f.manager.answer({ agentId, answer: '同意推送' })).toBe('answered');
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
    expect(state.operations).toHaveLength(3);
    expect(toolResultText(f.fixture.requests[5]!, 'p4')).toContain('"status":"uploaded"');
  });

  it('kill aborts a pending push before any transfer starts', async () => {
    const state = managerPushState();
    state.feedback = (operation, signal) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('推送已中止')), { once: true });
    });
    let agentId = '';
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) {
        await mkdir(path.join(f.storageDirectory, 'subagents', agentId, 'artifacts'), { recursive: true });
        await writeFile(path.join(f.storageDirectory, 'subagents', agentId, 'artifacts', 'report.md'), 'x');
        return { calls: [{ id: 'p1', name: 'push_artifact', arguments: { artifactPath: 'report.md', remotePath: '/srv/report.md' } }] };
      }
      return { text: '好的。' };
    }, pushChannel(state));
    ({ agentId } = f.manager.spawn({ briefing: '推送报告。', targetHostId: 'host-1', kind: 'prepare' }));
    await vi.waitFor(() => expect(state.operations).toHaveLength(1), { timeout: 5000 });
    f.manager.kill(agentId);
    expect(await f.manager.wait(agentId, 20_000)).toEqual({ status: 'killed' });
    expect(state.uploads).toHaveLength(0);
  });

  it('omits push_artifact when no host is bound at spawn', async () => {
    const state = managerPushState();
    let agentId = '';
    let request = 0;
    const f = await managerSetup(async () => {
      request += 1;
      if (request === 1) return { calls: [{ id: 'p1', name: 'push_artifact', arguments: { artifactPath: 'report.md', remotePath: '/srv/report.md' } }] };
      if (request === 2) return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(RESEARCH_RECEIPT) }] };
      return { text: '完成。' };
    }, pushChannel(state));
    ({ agentId } = f.manager.spawn({ briefing: '纯本地调查。', kind: 'research' }));
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toEqual({ status: 'done', receipt: RESEARCH_RECEIPT });
    expect(state.operations).toHaveLength(0);
    // The unbound session never offers the tool: the model's push call is absent
    // from the transcript because the tool itself is not registered.
    expect(f.fixture.requests[1]!.messages.some((message) => message.role === 'tool')).toBe(true);
  });
});
