import { afterEach, expect, it, vi } from 'vitest';
import { SqliteStore, SshCommandTerminal, SshTransport } from '@cloudhelm/adapters';
import { operationNeedsVerification, type OperationView } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { AppState } from '../../../apps/desktop/src/main/app-state.js';
import { securityWorker } from './security-worker-fixture.js';
import { fixtureMessageText, openAiFixture } from './openai-sse-fixture.js';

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

it('approval tokens die across a mid-approval restart; the un-dispatched operation recovers as not-dispatched and a fresh approval dispatches exactly once', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('ask'), { autoRejectApproval: false });
  const models: Array<Awaited<ReturnType<typeof openAiFixture>>> = [];
  try {
    const oldModel = await openAiFixture(async (request) => {
      if (request.messages.every((message) => message.tool_call_id !== 'run')) {
        return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'docker build .' } }] };
      }
      return { text: '旧审批已拒绝，未执行。' };
    });
    models.push(oldModel);
    const oldTask = f.task('docker build .');
    await f.start(oldTask, profile(oldModel.baseUrl));
    const staleApprovalId = await approvalIdFor(f, oldTask.id);
    expect(dispatched).toEqual([]); // Approval still pending: zero dispatch.
    f.state.runtimeStopped();

    const disk = new SqliteStore(f.file);
    const recovered = new AppState(disk, () => {});
    const freshWorker = f.createWorker();
    try {
      expect(recovered.getTask(oldTask.id).status).toBe('recovering');
      const recoveredOperations = recovered.snapshot().operations.filter((operation) => operation.taskId === oldTask.id);
      expect(recoveredOperations).toHaveLength(1);
      expect(recoveredOperations[0]).toMatchObject({ status: 'failed', failureKind: 'not-dispatched', effects: 'none' });
      expect(recoveredOperations.every((operation) => !operationNeedsVerification(operation))).toBe(true);
      await expect(freshWorker.dispatch({ method: 'decide-approval', approvalId: staleApprovalId, approved: true }))
        .rejects.toThrow('Approval expired');
      expect(dispatched).toEqual([]);

      const newModel = await openAiFixture(async (request) => {
        if (request.messages.every((message) => message.tool_call_id !== 'run')) {
          return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'rsync ./public host:/srv/public' } }] };
        }
        return { text: '新审批的操作已执行。' };
      });
      models.push(newModel);
      const newTask = f.task('rsync ./public host:/srv/public');
      await f.start(newTask, profile(newModel.baseUrl), freshWorker);
      const freshApprovalId = await approvalIdFor(f, newTask.id);
      await freshWorker.dispatch({ method: 'decide-approval', approvalId: freshApprovalId, approved: true });
      await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
      expect(dispatched[0]!.command).toBe('rsync ./public host:/srv/public');
      dispatched[0]!.exit(0);
      await vi.waitFor(() => expect(f.state.getTask(newTask.id).status).toBe('answered'), { timeout: 15000 });
      expect(dispatched).toHaveLength(1); // The interrupted operation was never replayed.
      // The takeover denies the interrupted round's still-pending approval on the old
      // worker: the stale turn must end without any dispatch.
      await f.server.dispatch({ method: 'decide-approval', approvalId: staleApprovalId, approved: false });
      await vi.waitFor(() => expect(f.state.getTask(oldTask.id).status).toBe('answered'), { timeout: 15000 });
      expect(dispatched).toHaveLength(1);
    } finally { recovered.close(); disk.close(); }
    expect(models.flatMap((model) => model.errors)).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    for (const model of models) await model.close();
    await f.close();
  }
}, 30000);

it('a negative operation-record ack keeps dispatch at zero and returns the failure to the model without replay', async () => {
  const { dispatched } = mockTransport();
  const commitSpy = vi.spyOn(AppState.prototype, 'commitOperation').mockImplementationOnce(() => {
    throw new Error('synthetic storage unavailable');
  });
  const f = await securityWorker(hostOf('permissive'));
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'touch /tmp/g4-negative-ack' } }] };
    }
    const feedback = fixtureMessageText(request.messages.find((message) => message.tool_call_id === 'run')!);
    expect(feedback).toContain('操作记录未获得持久化确认');
    return { text: '后端未确认操作记录，已停止。' };
  });
  try {
    const task = f.task('touch /tmp/g4-negative-ack');
    await f.start(task, profile(model.baseUrl));
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('paused'), { timeout: 15000 });
    expect(dispatched).toEqual([]);
    expect(commitSpy).toHaveBeenCalledTimes(1); // No retry after a negative ack.
    const operations = operationsOf(f, task.id);
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ status: 'proposed' });
    expect(model.errors).toEqual([]);
  } finally { await model.close(); await f.close(); }
}, 30000);

it('a settled approval dispatches exactly once; repeated decisions are rejected', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('ask'), { autoRejectApproval: false });
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'docker build .' } }] };
    }
    return { text: '已执行。' };
  });
  try {
    const task = f.task('docker build .');
    await f.start(task, profile(model.baseUrl));
    const approvalId = await approvalIdFor(f, task.id);
    await f.server.dispatch({ method: 'decide-approval', approvalId, approved: true });
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
    expect(dispatched[0]!.command).toBe('docker build .');
    dispatched[0]!.exit(0);
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('answered'), { timeout: 15000 });
    expect(dispatched).toHaveLength(1);
    await expect(f.server.dispatch({ method: 'decide-approval', approvalId, approved: true })).rejects.toThrow('Approval expired');
    await expect(f.server.dispatch({ method: 'decide-approval', approvalId, approved: false })).rejects.toThrow('Approval expired');
    expect(operationsOf(f, task.id)).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    expect(model.errors).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    await model.close(); await f.close();
  }
}, 30000);

it('a host safety update during approval closes the card; the generation check denies execution and late decisions expire', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('ask'), { autoRejectApproval: false });
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'docker build .' } }] };
    }
    return { text: '审批已失效，未执行。' };
  });
  try {
    const task = f.task('docker build .');
    await f.start(task, profile(model.baseUrl));
    const approvalId = await approvalIdFor(f, task.id);
    await f.server.dispatch({ method: 'update-host-safety', hostId: 'host', mode: 'ask',
      protectedReadPaths: [], protectedWritePaths: [], revision: 2 });
    await vi.waitFor(() => {
      expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'denied', ruleId: 'authorization-expired' });
    }, { timeout: 15000 });
    expect(f.messages.some((message) => 'event' in message && message.event.type === 'approval-close' && message.event.id === approvalId)).toBe(true);
    await expect(f.server.dispatch({ method: 'decide-approval', approvalId, approved: true })).rejects.toThrow('Approval expired');
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('answered'), { timeout: 15000 });
    expect(dispatched).toEqual([]); // Never re-checked under the current generation: zero dispatch.
    expect(model.errors).toEqual([]);
  } finally { await model.close(); await f.close(); }
}, 30000);

it('a sudo authentication challenge does not survive a restart: the fresh worker rejects the answer and no password reaches the transport', async () => {
  const { dispatched } = mockTransport();
  const authListeners = new Map<SshCommandTerminal, (challenge: { id: string; prompt?: string }) => void>();
  vi.spyOn(SshCommandTerminal.prototype, 'onAuthentication').mockImplementation(function (this: SshCommandTerminal, listener) {
    authListeners.set(this, listener);
  });
  const answerAuthentication = vi.spyOn(SshCommandTerminal.prototype, 'answerAuthentication').mockReturnValue(false);
  const write = vi.spyOn(SshCommandTerminal.prototype, 'write').mockImplementation(() => {});
  const f = await securityWorker(hostOf('permissive'));
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'sudo docker ps' } }] };
    }
    return { text: '已完成。' };
  });
  try {
    const task = f.task('sudo docker ps');
    await f.start(task, profile(model.baseUrl));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
    expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'running' });
    const listener = [...authListeners.values()].at(-1)!;
    listener({ id: 'sudo-challenge-1', prompt: '[sudo] password for user:' });
    const inputRequest = await vi.waitFor(() => {
      for (const message of f.messages) {
        if (!('event' in message) || message.event.type !== 'input-open' || message.event.value.taskId !== task.id) continue;
        return message.event.value;
      }
      throw new Error('sudo input request has not opened yet');
    }, { timeout: 15000 });
    expect(inputRequest.kind).toBe('secret');
    expect(inputRequest.operationId).toBeTruthy();

    f.state.runtimeStopped();
    expect(f.state.getTask(task.id).status).toBe('recovering');
    expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'unknown' });
    const freshWorker = f.createWorker();
    await expect(freshWorker.dispatch({ method: 'answer-input', requestId: inputRequest.id, answer: 'synthetic-password' }))
      .rejects.toThrow('Input request expired');
    expect(answerAuthentication).toHaveBeenCalledTimes(0);
    expect(write).toHaveBeenCalledTimes(0);
    expect(dispatched).toHaveLength(1); // No second dispatch from the stale window.
    expect(model.errors).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    await model.close(); await f.close();
  }
}, 30000);

it('an approved approval is still denied when the host policy update lands before the gate resumes', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('ask'), { autoRejectApproval: false });
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'docker build .' } }] };
    }
    return { text: '审批已失效，未执行。' };
  });
  try {
    const task = f.task('docker build .');
    await f.start(task, profile(model.baseUrl));
    const approvalId = await approvalIdFor(f, task.id);
    // Settle the approval and land the new policy inside the same macrotask: the
    // gate must re-check the review generation before it resumes.
    const decided = f.server.dispatch({ method: 'decide-approval', approvalId, approved: true });
    const updated = f.server.dispatch({ method: 'update-host-safety', hostId: 'host', mode: 'ask',
      protectedReadPaths: [], protectedWritePaths: [], revision: 2 });
    await decided; await updated;
    await vi.waitFor(() => {
      expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'denied', ruleId: 'authorization-expired' });
    }, { timeout: 15000 });
    await expect(f.server.dispatch({ method: 'decide-approval', approvalId, approved: true })).rejects.toThrow('Approval expired');
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('answered'), { timeout: 15000 });
    expect(dispatched).toEqual([]);
    expect(model.errors).toEqual([]);
  } finally { await model.close(); await f.close(); }
}, 30000);

it('a host safety update that lands first closes the pending approval and rejects the late decision', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('ask'), { autoRejectApproval: false });
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'docker build .' } }] };
    }
    return { text: '审批已失效，未执行。' };
  });
  try {
    const task = f.task('docker build .');
    await f.start(task, profile(model.baseUrl));
    const approvalId = await approvalIdFor(f, task.id);
    const updated = f.server.dispatch({ method: 'update-host-safety', hostId: 'host', mode: 'ask',
      protectedReadPaths: [], protectedWritePaths: [], revision: 2 });
    await expect(f.server.dispatch({ method: 'decide-approval', approvalId, approved: true })).rejects.toThrow('Approval expired');
    await updated;
    await vi.waitFor(() => {
      expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'denied', ruleId: 'authorization-expired' });
    }, { timeout: 15000 });
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('answered'), { timeout: 15000 });
    expect(dispatched).toEqual([]);
    expect(model.errors).toEqual([]);
  } finally { await model.close(); await f.close(); }
}, 30000);
