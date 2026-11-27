import { afterEach, expect, it, vi } from 'vitest';
import { SqliteStore, SshCommandTerminal, SshTransport } from '@cloudhelm/adapters';
import { TerminalManager } from '@cloudhelm/application';
import type { ConversationInput, OperationExecutor } from '@cloudhelm/core';
import { operationNeedsVerification, type MessageDocument, type OperationView, type TaskView } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { AppState } from '../../../apps/desktop/src/main/app-state.js';
import { securityWorker } from './security-worker-fixture.js';
import { TaskRunner } from './task-runner-fixture.js';
import { openAiFixture } from './openai-sse-fixture.js';

vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => false } }));
afterEach(() => vi.restoreAllMocks());

type WorkerFixture = Awaited<ReturnType<typeof securityWorker>>;

function hostOf(defaultMode: 'ask' | 'permissive'): RuntimeHost {
  return { id: 'host', label: 'fixture', address: '192.0.2.1', port: 22, username: 'user', auth: 'agent',
    status: 'connected', protectedPaths: [], defaultMode, policyRevision: 1 };
}

function profile(baseUrl: string) {
  return { provider: 'cloudhelm-custom' as const, modelId: 'fixture', apiKey: 'fixture-only', baseUrl };
}

const document = (id: string, text: string): MessageDocument => ({ requestId: id, parts: [{ type: 'text', text }] });

interface HeldCommand { command: string; exit(code?: number): void }

function mockTransport() {
  vi.spyOn(SshTransport.prototype, 'matchesConnection').mockReturnValue(true);
  vi.spyOn(SshTransport.prototype, 'execFixed').mockResolvedValue({ exitCode: 0, output: '/srv/app\n' });
  const exits = new Map<SshCommandTerminal, (code: number | undefined) => void>();
  vi.spyOn(SshCommandTerminal.prototype, 'onExit').mockImplementation(function (this: SshCommandTerminal, listener) { exits.set(this, listener); });
  const dispatched: HeldCommand[] = [];
  vi.spyOn(SshCommandTerminal.prototype, 'execute').mockImplementation(async function (this: SshCommandTerminal, command, _cwd, authorized) {
    expect(authorized()).toBe(true);
    dispatched.push({ command, exit: (code) => exits.get(this)!(code) });
  });
  return { dispatched };
}

function approvalIdFor(f: WorkerFixture, taskId: string): Promise<string> {
  return vi.waitFor(() => {
    for (const message of f.messages) {
      if (!('event' in message) || message.event.type !== 'approval-open' || message.event.value.taskId !== taskId) continue;
      return message.event.value.id;
    }
    throw new Error(`approval for task ${taskId} has not opened yet`);
  }, { timeout: 15000 });
}

function operationsOf(f: WorkerFixture, taskId: string): OperationView[] {
  return f.store.list<OperationView>('operations').filter((operation) => operation.taskId === taskId);
}

it('an authorized operation reaches the transport exactly once across propose, approval, dispatch, completion and a main restart', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('ask'), { autoRejectApproval: false });
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec', hostId: 'host', command: 'docker build .' } }] };
    }
    return { text: '已完成。' };
  });
  try {
    const task = f.task('docker build .');
    await f.start(task, profile(model.baseUrl));
    const approvalId = await approvalIdFor(f, task.id);
    expect(dispatched).toEqual([]); // Propose and approval alone never touch the transport.
    await f.server.dispatch({ method: 'decide-approval', approvalId, approved: true });
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 }); // Observe the real handover first.
    expect(dispatched[0]!.command).toBe('docker build .');
    dispatched[0]!.exit(0);
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('answered'), { timeout: 15000 });
    expect(dispatched).toHaveLength(1); // Exactly one handover across the whole lifecycle.
    expect(operationsOf(f, task.id)).toEqual([expect.objectContaining({ status: 'succeeded' })]);

    f.state.runtimeStopped();
    const disk = new SqliteStore(f.file);
    const recovered = new AppState(disk, () => {});
    try {
      expect(recovered.getTask(task.id).status).toBe('answered');
      const operation = recovered.snapshot().operations.find((item) => item.taskId === task.id)!;
      expect(operation.status).toBe('succeeded');
      expect(operationNeedsVerification(operation)).toBe(false);
    } finally { recovered.close(); disk.close(); }
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(dispatched).toHaveLength(1); // The restarted authority never replays a settled operation.
    expect(model.errors).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    await model.close(); await f.close();
  }
}, 30000);

it('two follow-up messages queued concurrently deliver once each and dispatch two distinct operations exactly once', async () => {
  const host = hostOf('permissive');
  let release!: () => void;
  const firstReply = new Promise<void>((resolve) => { release = resolve; });
  let requests = 0;
  const model = await openAiFixture(async () => {
    requests++;
    if (requests === 1) { await firstReply; return { text: '开始处理。' }; }
    if (requests === 2) return { calls: [{ id: 'run-a', name: 'shell', arguments: { action: 'exec', hostId: 'host', command: 'echo g4-a' } }] };
    if (requests === 3) return { text: '第一条已执行。' };
    if (requests === 4) return { calls: [{ id: 'run-b', name: 'shell', arguments: { action: 'exec', hostId: 'host', command: 'echo g4-b' } }] };
    return { text: '第二条已执行。' };
  });
  const task: TaskView = { id: 'g4-queue', goal: '初始请求', hostIds: ['host'], localScopes: [],
    provider: 'cloudhelm-custom', modelId: 'fixture', status: 'draft', requestCount: 0, requestLimit: 10, createdAt: 1, updatedAt: 1 };
  const receipts: ConversationInput[] = [];
  const executions: string[] = [];
  const terminal = new TerminalManager({ data() {}, state() {} });
  const terminalId = terminal.open(host.id, { onData() {}, onClose() {}, write() {}, resize() {}, close() {} }, task.id, '/home/ubuntu');
  const execute = vi.fn(async (...[operation]: Parameters<OperationExecutor['execute']>) => {
    executions.push(operation.id);
    return { operationId: operation.id, status: 'succeeded' as const, exitCode: 0, stdoutTail: 'ok' };
  });
  const runner = new TaskRunner(task, [host], { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'synthetic', baseUrl: model.baseUrl },
    [], terminal, { execute }, async () => terminalId,
    { event() {}, requestApproval: async () => false, cancelApproval() {},
      commitInput: async (value) => { receipts.push(structuredClone(value)); } });
  try {
    const start = runner.start();
    await vi.waitFor(() => expect(requests).toBe(1), { timeout: 15000 });
    await runner.message('第一条跟进', document('g4-message-a', '第一条跟进'), undefined, undefined, 'followUp');
    await runner.message('第二条跟进', document('g4-message-b', '第二条跟进'), undefined, undefined, 'followUp');
    expect(receipts.filter((value) => value.status === 'delivered')).toEqual([]); // Queued, not yet delivered.
    release();
    await start;
    expect(requests).toBe(5); // One gated turn plus one call and one conclusion per queued message.
    expect(executions).toHaveLength(2);
    expect(new Set(executions).size).toBe(2); // Two distinct operations, each handed over exactly once.
    expect(receipts.filter((value) => value.status === 'delivered').map((value) => value.id)).toEqual(['g4-message-a', 'g4-message-b']);
    expect(task.status).toBe('answered');
    expect(model.errors).toEqual([]);
  } finally { release(); runner.dispose(); await model.close(); }
}, 30000);

it('concurrent starts keep a single authority and deletion is refused until the conversation settles', async () => {
  const { dispatched } = mockTransport();
  let release!: () => void;
  const firstReply = new Promise<void>((resolve) => { release = resolve; });
  const f = await securityWorker(hostOf('permissive'));
  const model = await openAiFixture(async () => { await firstReply; return { text: '完成。' }; });
  try {
    const task = f.task('单一权威竞争');
    const first = f.start(task, profile(model.baseUrl));
    const second = f.start(task, profile(model.baseUrl));
    const outcome = await Promise.allSettled([first, second]);
    const loser = outcome[1]!;
    if (loser.status !== 'rejected') throw new Error('the second start-task must lose the race');
    expect(String(loser.reason)).toBe('Error: Task is already active');
    expect(outcome[0]!.status).toBe('fulfilled');
    await expect(f.server.dispatch({ method: 'delete-task', taskId: task.id })).rejects.toThrow('对话仍在运行，无法删除');
    expect(await f.server.dispatch({ method: 'has-task', taskId: task.id })).toBe(true);
    release();
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('answered'), { timeout: 15000 });
    await f.server.dispatch({ method: 'delete-task', taskId: task.id });
    expect(await f.server.dispatch({ method: 'has-task', taskId: task.id })).toBe(false);
    expect(dispatched).toEqual([]);
    expect(model.errors).toEqual([]);
  } finally { release(); await model.close(); await f.close(); }
}, 30000);

it('an ssh reconnect during an in-flight handover neither resets nor duplicates the dispatch', async () => {
  const { dispatched } = mockTransport();
  const connectSpy = vi.spyOn(SshTransport.prototype, 'connect').mockResolvedValue(undefined);
  vi.spyOn(SshTransport.prototype, 'readEnvironment').mockRejectedValue(new Error('environment probe rejected'));
  const f = await securityWorker(hostOf('permissive'));
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec', hostId: 'host', command: 'touch /tmp/g4-reconnect' } }] };
    }
    return { text: '已完成。' };
  });
  try {
    const task = f.task('touch /tmp/g4-reconnect');
    await f.start(task, profile(model.baseUrl));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
    expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'running' });
    await f.server.dispatch({ method: 'connect', host: hostOf('permissive') });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(f.messages.some((message) => 'event' in message && message.event.type === 'host-status'
      && message.event.hostId === 'host' && message.event.status === 'connected')).toBe(true);
    expect(dispatched).toHaveLength(1); // The reconnect neither re-handed-over nor queued a second copy.
    dispatched[0]!.exit(0);
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('answered'), { timeout: 15000 });
    expect(operationsOf(f, task.id)).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    expect(dispatched).toHaveLength(1);
    expect(model.errors).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    await model.close(); await f.close();
  }
}, 30000);

it('two worker servers never share one task: ownership is visible, fenced and transferable only through deletion', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('permissive'));
  const workerB = f.createWorker();
  const models: Array<Awaited<ReturnType<typeof openAiFixture>>> = [];
  try {
    const modelA = await openAiFixture(async (request) => {
      if (request.messages.every((message) => message.tool_call_id !== 'run')) {
        return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec', hostId: 'host', command: 'touch /tmp/g4-owner-a' } }] };
      }
      return { text: '已完成。' };
    });
    models.push(modelA);
    const taskA = f.task('touch /tmp/g4-owner-a');
    await f.start(taskA, profile(modelA.baseUrl));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
    expect(await f.server.dispatch({ method: 'has-task', taskId: taskA.id })).toBe(true);
    expect(await workerB.dispatch({ method: 'has-task', taskId: taskA.id })).toBe(false);
    await expect(workerB.dispatch({ method: 'task-message', taskId: taskA.id, text: '跟进' })).rejects.toThrow('请先恢复对话');
    dispatched[0]!.exit(0);
    await vi.waitFor(() => expect(f.state.getTask(taskA.id).status).toBe('answered'), { timeout: 15000 });
    expect(await f.server.dispatch({ method: 'has-task', taskId: taskA.id })).toBe(true); // Authority survives completion.
    await f.server.dispatch({ method: 'delete-task', taskId: taskA.id });
    expect(await f.server.dispatch({ method: 'has-task', taskId: taskA.id })).toBe(false);
    expect(await workerB.dispatch({ method: 'has-task', taskId: taskA.id })).toBe(false);

    const modelB = await openAiFixture(async (request) => {
      if (request.messages.every((message) => message.tool_call_id !== 'run')) {
        return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec', hostId: 'host', command: 'touch /tmp/g4-owner-b' } }] };
      }
      return { text: '已完成。' };
    });
    models.push(modelB);
    const taskB = f.task('touch /tmp/g4-owner-b');
    await f.start(taskB, profile(modelB.baseUrl), workerB);
    await vi.waitFor(() => expect(dispatched).toHaveLength(2), { timeout: 15000 });
    expect(dispatched[1]!.command).toBe('touch /tmp/g4-owner-b');
    expect(await workerB.dispatch({ method: 'has-task', taskId: taskB.id })).toBe(true);
    expect(await f.server.dispatch({ method: 'has-task', taskId: taskB.id })).toBe(false);
    dispatched[1]!.exit(0);
    await vi.waitFor(() => expect(f.state.getTask(taskB.id).status).toBe('answered'), { timeout: 15000 });
    expect(models.flatMap((model) => model.errors)).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    for (const model of models) await model.close();
    await f.close();
  }
}, 30000);
