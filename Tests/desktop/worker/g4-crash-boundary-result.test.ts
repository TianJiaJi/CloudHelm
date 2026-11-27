import { afterEach, expect, it, vi } from 'vitest';
import { SqliteStore, SshCommandTerminal, SshTransport } from '@cloudhelm/adapters';
import { operationNeedsVerification, type OperationView } from '@cloudhelm/contracts';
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

function operationsOf(f: WorkerFixture, taskId: string): OperationView[] {
  return f.store.list<OperationView>('operations').filter((operation) => operation.taskId === taskId);
}

it('a late exit after the kill settles on the original operation only: one record, one dispatch, no new round', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('permissive'));
  let requests = 0;
  const model = await openAiFixture(async (request) => {
    requests++;
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'touch /tmp/g4-late-exit' } }] };
    }
    return { text: '已完成。' };
  });
  try {
    const task = f.task('touch /tmp/g4-late-exit');
    await f.start(task, profile(model.baseUrl));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
    const operationId = operationsOf(f, task.id)[0]!.id;
    expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'running' });

    f.state.runtimeStopped();
    expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'unknown' });

    dispatched[0]!.exit(0); // The late real exit evidence arrives after the kill.
    await vi.waitFor(() => expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'succeeded', exitCode: 0 }), { timeout: 15000 });
    const settled = operationsOf(f, task.id);
    expect(settled).toHaveLength(1); // Settled on the original operation, no second record.
    expect(settled[0]!.id).toBe(operationId);
    // The interrupted round cannot mint a new model request against a crashed
    // Main (its projection says 'recovering'): the late result settles the
    // operation only and the round fails closed instead of waking up.
    await vi.waitFor(() => expect(f.state.getTask(task.id)).toMatchObject({ status: 'failed', resumeReason: 'model' }), { timeout: 15000 });
    expect(dispatched).toHaveLength(1);
    expect(requests).toBe(1); // No new round was opened by the late result.
    expect(model.errors).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    await model.close(); await f.close();
  }
}, 30000);

it('a reconciliation interrupted between prepare and commit keeps the lock, and the durable acceptance survives restarts to release exactly one new write', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('permissive'));
  const models: Array<Awaited<ReturnType<typeof openAiFixture>>> = [];
  try {
    const model = await openAiFixture(async (request) => {
      if (request.messages.every((message) => message.tool_call_id !== 'run')) {
        return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'touch /tmp/g4-two-step' } }] };
      }
      return { text: '已完成。' };
    });
    models.push(model);
    const task = f.task('touch /tmp/g4-two-step');
    await f.start(task, profile(model.baseUrl));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
    const operationId = operationsOf(f, task.id)[0]!.id;

    f.state.runtimeStopped();
    const disk = new SqliteStore(f.file);
    const recovered = new AppState(disk, () => {});
    const freshWorker = f.createWorker();
    try {
      const unresolved = recovered.snapshot().operations.filter(operationNeedsVerification);
      expect(unresolved).toHaveLength(1);
      await freshWorker.dispatch({ method: 'restore-operations', riskBindings: recovered.hostRiskBindings(),
        operations: unresolved.map(({ id, hostId }) => ({ id, hostId })) });

      await freshWorker.dispatch({ method: 'prepare-operation-risk', operationId, hostId: 'host' }); // Step one releases nothing.
      const writeModel = await openAiFixture(async (request) => {
        if (request.messages.every((message) => message.tool_call_id !== 'run')) {
          return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'touch /tmp/g4-two-step-write' } }] };
        }
        return { text: '存在未决操作，写被拒绝。' };
      });
      models.push(writeModel);
      const writeTask = f.task('touch /tmp/g4-two-step-write');
      await f.start(writeTask, profile(writeModel.baseUrl), freshWorker);
      await vi.waitFor(() => expect(operationsOf(f, writeTask.id)[0]).toMatchObject({ failureKind: 'unresolved-prior-operation' }), { timeout: 15000 });
      expect(dispatched).toHaveLength(1); // The lock survives prepare.

      const accepted = recovered.acceptOperationRisk(operationId, '两步对账中断后继续接管。', Date.now());
      expect(accepted.status).toBe('unknown');
      expect(accepted.reconciledAt).toBeGreaterThan(0);
    } finally { recovered.close(); disk.close(); }

    const disk2 = new SqliteStore(f.file);
    const recoveredAgain = new AppState(disk2, () => {});
    const rebuiltWorker = f.createWorker();
    try {
      const reopened = recoveredAgain.snapshot().operations.find((operation) => operation.id === operationId)!;
      expect(reopened.status).toBe('unknown'); // The disposition never rolls the unknown outcome back.
      expect(reopened.reconciledAt).toBeGreaterThan(0);
      expect(reopened.reconciliation?.kind).toBe('risk-accepted');
      expect(operationNeedsVerification(reopened)).toBe(false);

      await rebuiltWorker.dispatch({ method: 'commit-operation-risk', operation: structuredClone(reopened) });
      await rebuiltWorker.dispatch({ method: 'commit-operation-risk', operation: structuredClone(reopened) }); // Idempotent commit.

      const finalModel = await openAiFixture(async (request) => {
        if (request.messages.every((message) => message.tool_call_id !== 'run')) {
          return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'touch /tmp/g4-two-step-final' } }] };
        }
        return { text: '已执行。' };
      });
      models.push(finalModel);
      const finalTask = f.task('touch /tmp/g4-two-step-final');
      await f.start(finalTask, profile(finalModel.baseUrl), rebuiltWorker);
      await vi.waitFor(() => expect(dispatched).toHaveLength(2), { timeout: 15000 });
      expect(dispatched[1]!.command).toBe('touch /tmp/g4-two-step-final');
      dispatched[1]!.exit(0);
      await vi.waitFor(() => expect(f.state.getTask(finalTask.id).status).toBe('answered'), { timeout: 15000 });
      expect(dispatched.filter((item) => item.command === 'touch /tmp/g4-two-step')).toHaveLength(1); // The original was never replayed.
    } finally { recoveredAgain.close(); disk2.close(); }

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
