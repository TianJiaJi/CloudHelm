import { afterEach, expect, it, vi } from 'vitest';
import { SqliteStore, SshCommandTerminal, SshTransport } from '@cloudhelm/adapters';
import { operationNeedsVerification, type ClarificationRequest, type OperationView } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { AppState } from '../../../apps/desktop/src/main/app-state.js';
import { securityWorker } from './security-worker-fixture.js';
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

it('a kill after the transport handover is observed keeps the write lock across restart; read-only passes and risk reconciliation releases exactly one new write', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('permissive'));
  const models: Array<Awaited<ReturnType<typeof openAiFixture>>> = [];
  try {
    const model = await openAiFixture(async (request) => {
      if (request.messages.every((message) => message.tool_call_id !== 'run')) {
        return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'touch /tmp/g4-handover-crash' } }] };
      }
      return { text: '已完成。' };
    });
    models.push(model);
    const task = f.task('touch /tmp/g4-handover-crash');
    await f.start(task, profile(model.baseUrl));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
    const operationId = operationsOf(f, task.id)[0]!.id;
    expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'running' });

    f.state.runtimeStopped();
    expect(f.state.getTask(task.id).status).toBe('recovering');
    expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'unknown' });

    const disk = new SqliteStore(f.file);
    const recovered = new AppState(disk, () => {});
    const freshWorker = f.createWorker();
    try {
      const unresolved = recovered.snapshot().operations.filter(operationNeedsVerification);
      expect(unresolved).toHaveLength(1);
      await freshWorker.dispatch({ method: 'restore-operations', riskBindings: recovered.hostRiskBindings(),
        operations: unresolved.map(({ id, hostId }) => ({ id, hostId })) });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(dispatched).toHaveLength(1); // A handed-over operation is never auto re-sent.

      const queryModel = await openAiFixture(async (request) => {
        if (request.messages.every((message) => message.tool_call_id !== 'run')) {
          return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'df -h' } }] };
        }
        return { text: '磁盘已检查。' };
      });
      models.push(queryModel);
      const queryTask = f.task('df -h');
      await f.start(queryTask, profile(queryModel.baseUrl), freshWorker);
      await vi.waitFor(() => expect(dispatched).toHaveLength(2), { timeout: 15000 });
      expect(dispatched[1]!.command).toBe('df -h'); // Read-only inspection passes first.
      dispatched[1]!.exit(0);
      await vi.waitFor(() => expect(f.state.getTask(queryTask.id).status).toBe('answered'), { timeout: 15000 });

      await freshWorker.dispatch({ method: 'prepare-operation-risk', operationId, hostId: 'host' });
      const accepted = recovered.acceptOperationRisk(operationId, '用户只读核验后接管未知结果。', Date.now());
      expect(accepted.status).toBe('unknown');
      expect(accepted.reconciledAt).toBeGreaterThan(0);
      await freshWorker.dispatch({ method: 'commit-operation-risk', operation: structuredClone(accepted) });
      await freshWorker.dispatch({ method: 'commit-operation-risk', operation: structuredClone(accepted) }); // Idempotent release.

      const writeModel = await openAiFixture(async (request) => {
        if (request.messages.every((message) => message.tool_call_id !== 'run')) {
          return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'touch /tmp/g4-handover-released' } }] };
        }
        return { text: '已执行。' };
      });
      models.push(writeModel);
      const writeTask = f.task('touch /tmp/g4-handover-released');
      await f.start(writeTask, profile(writeModel.baseUrl), freshWorker);
      await vi.waitFor(() => expect(dispatched).toHaveLength(3), { timeout: 15000 });
      expect(dispatched[2]!.command).toBe('touch /tmp/g4-handover-released');
      dispatched[2]!.exit(0);
      await vi.waitFor(() => expect(f.state.getTask(writeTask.id).status).toBe('answered'), { timeout: 15000 });
      expect(dispatched.filter((item) => item.command === 'touch /tmp/g4-handover-crash')).toHaveLength(1); // The original was never replayed.
    } finally { recovered.close(); disk.close(); }

    dispatched[0]!.exit(0); // The late real result settles the interrupted operation only.
    await vi.waitFor(() => expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'succeeded', exitCode: 0 }), { timeout: 15000 });
    await vi.waitFor(() => expect(f.state.getTask(task.id)).toMatchObject({ status: 'failed', resumeReason: 'model' }), { timeout: 15000 });
    expect(models.flatMap((item) => item.errors)).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    for (const item of models) await item.close();
    await f.close();
  }
}, 30000);

it('a kill during a pending approval and clarification expires both in-memory states with zero dispatch and no auto resume', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('ask'), { autoRejectApproval: false });
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'docker build .' } }] };
    }
    return { text: '旧审批已拒绝，未执行。' };
  });
  try {
    const task = f.task('docker build .');
    await f.start(task, profile(model.baseUrl));
    const approvalId = await approvalIdFor(f, task.id);
    const clarification: ClarificationRequest = { id: 'g4-clarification-pending', taskId: task.id, toolCallId: 'run',
      generation: 'g4-1', questions: [{ id: 'q1', prompt: '确认镜像标签?' }], createdAt: Date.now(),
      expiresAt: Date.now() + 60_000, status: 'pending' };
    f.state.record({ type: 'clarification', value: clarification });
    expect(dispatched).toEqual([]);

    f.state.runtimeStopped();
    expect(f.state.getTask(task.id).status).toBe('paused'); // The expired clarification paused the round.
    expect(f.state.snapshot().approvals).toEqual([]);
    expect(f.state.snapshot().clarifications?.find((item) => item.id === clarification.id)?.status).toBe('expired');

    const disk = new SqliteStore(f.file);
    const recovered = new AppState(disk, () => {});
    try {
      expect(recovered.getTask(task.id).status).toBe('paused');
      expect(recovered.snapshot().approvals).toEqual([]);
      expect(recovered.snapshot().clarifications?.find((item) => item.id === clarification.id)?.status).toBe('expired');
      const projection = recovered.snapshot().operations.filter((operation) => operation.taskId === task.id);
      expect(projection).toHaveLength(1);
      expect(projection[0]).toMatchObject({ status: 'failed', failureKind: 'not-dispatched', effects: 'none' });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(dispatched).toEqual([]); // Neither the approval nor the clarification wakes the conversation.
    } finally { recovered.close(); disk.close(); }

    await f.server.dispatch({ method: 'decide-approval', approvalId, approved: false });
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('answered'), { timeout: 15000 });
    expect(dispatched).toEqual([]);
    expect(model.errors).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    await model.close(); await f.close();
  }
}, 30000);

it('a worker rebuild after an unknown outcome restores the lock idempotently; writes stay blocked, read-only passes and the original is never re-executed', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('permissive'));
  const models: Array<Awaited<ReturnType<typeof openAiFixture>>> = [];
  try {
    const model = await openAiFixture(async (request) => {
      if (request.messages.every((message) => message.tool_call_id !== 'run')) {
        return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'touch /tmp/g4-rebuild-unknown' } }] };
      }
      return { text: '结果未知，已暂停。' };
    });
    models.push(model);
    const task = f.task('touch /tmp/g4-rebuild-unknown');
    await f.start(task, profile(model.baseUrl));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
    dispatched[0]!.exit(undefined); // Actual TerminalManager observation: no exit code.
    await vi.waitFor(() => expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'unknown' }), { timeout: 15000 });
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('paused'), { timeout: 15000 });

    await f.server.dispatch({ method: 'delete-task', taskId: task.id }); // The rebuild really closes the old runner.
    expect(await f.server.dispatch({ method: 'has-task', taskId: task.id })).toBe(false);

    f.state.runtimeStopped();
    const disk = new SqliteStore(f.file);
    const recovered = new AppState(disk, () => {});
    const freshWorker = f.createWorker();
    try {
      const unresolved = recovered.snapshot().operations.filter(operationNeedsVerification);
      expect(unresolved).toHaveLength(1);
      const restore = { method: 'restore-operations' as const, riskBindings: recovered.hostRiskBindings(),
        operations: unresolved.map(({ id, hostId }) => ({ id, hostId })) };
      await freshWorker.dispatch(restore);
      await freshWorker.dispatch(structuredClone(restore)); // Restoring twice stays idempotent.

      const writeModel = await openAiFixture(async (request) => {
        if (request.messages.every((message) => message.tool_call_id !== 'run')) {
          return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'touch /tmp/g4-rebuild-write' } }] };
        }
        return { text: '存在未决操作，写被拒绝。' };
      });
      models.push(writeModel);
      const writeTask = f.task('touch /tmp/g4-rebuild-write');
      await f.start(writeTask, profile(writeModel.baseUrl), freshWorker);
      await vi.waitFor(() => expect(operationsOf(f, writeTask.id)[0]).toMatchObject({ failureKind: 'unresolved-prior-operation' }), { timeout: 15000 });
      expect(dispatched).toHaveLength(1); // The retained lock allows no new dispatch.

      const queryModel = await openAiFixture(async (request) => {
        if (request.messages.every((message) => message.tool_call_id !== 'run')) {
          return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'df -h' } }] };
        }
        return { text: '磁盘已检查。' };
      });
      models.push(queryModel);
      const queryTask = f.task('df -h');
      await f.start(queryTask, profile(queryModel.baseUrl), freshWorker);
      await vi.waitFor(() => expect(dispatched).toHaveLength(2), { timeout: 15000 });
      expect(dispatched[1]!.command).toBe('df -h');
      dispatched[1]!.exit(0);
      await vi.waitFor(() => expect(f.state.getTask(queryTask.id).status).toBe('answered'), { timeout: 15000 });
      expect(dispatched.filter((item) => item.command === 'touch /tmp/g4-rebuild-unknown')).toHaveLength(1); // Never re-executed.
    } finally { recovered.close(); disk.close(); }
    expect(models.flatMap((item) => item.errors)).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    for (const item of models) await item.close();
    await f.close();
  }
}, 30000);
