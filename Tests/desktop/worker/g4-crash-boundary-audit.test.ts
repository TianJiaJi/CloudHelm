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

interface LostAck { id: string; taskId: string; operationId: string }

/** Fault injection for the audit persistence boundary: the durable ack for one
 * audit commit never reaches the worker, and the event-path publication is
 * optionally swallowed as well, so Main dies before either path records it. */
function loseAuditTrail(f: WorkerFixture, taskId: string, status: OperationView['status'], swallowEventPath: boolean) {
  const realRecord = f.state.record.bind(f.state);
  const realResolve = f.server.resolveOperationCommit.bind(f.server);
  if (swallowEventPath) {
    vi.spyOn(f.state, 'record').mockImplementation((event) => {
      if (event.type === 'operation' && event.value.taskId === taskId) return;
      realRecord(event);
    });
  }
  const lost: LostAck[] = [];
  vi.spyOn(f.server, 'resolveOperationCommit').mockImplementation((result) => {
    const ack = result as LostAck;
    const commit = f.messages.find((message) => 'commitOperation' in message && message.commitOperation.id === ack.id);
    if (commit && 'commitOperation' in commit && commit.commitOperation.value.taskId === taskId
      && commit.commitOperation.value.status === status) {
      lost.push({ id: ack.id, taskId: ack.taskId, operationId: ack.operationId });
      return;
    }
    realResolve(result);
  });
  return {
    lost,
    /** Releases every hung commit with an explicit negative ack: fail-closed. */
    releaseNegatively() {
      for (const ack of lost.splice(0)) realResolve({ ...ack, committed: false });
    }
  };
}

it('a kill between proposal and either persistence path leaves no durable operation, no dispatch and nothing to restart', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('permissive'));
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'touch /tmp/g4-audit-unpersisted' } }] };
    }
    const feedback = fixtureMessageText(request.messages.find((message) => message.tool_call_id === 'run')!);
    expect(feedback).toContain('操作记录未获得持久化确认');
    return { text: '操作未持久化，已停止。' };
  });
  try {
    const task = f.task('touch /tmp/g4-audit-unpersisted');
    const trail = loseAuditTrail(f, task.id, 'proposed', true);
    await f.start(task, profile(model.baseUrl));
    await vi.waitFor(() => expect(trail.lost).toHaveLength(1), { timeout: 15000 });
    expect(dispatched).toEqual([]); // No ack, no dispatch.
    expect(f.store.list<OperationView>('operations').filter((operation) => operation.taskId === task.id)).toEqual([]);

    const disk = new SqliteStore(f.file);
    const recovered = new AppState(disk, () => {});
    try {
      expect(recovered.snapshot().operations.filter((operation) => operation.taskId === task.id)).toEqual([]);
      expect(recovered.getTask(task.id).status).toBe('recovering');
    } finally { recovered.close(); disk.close(); }
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(dispatched).toEqual([]); // The restarted authority never dispatches an unpersisted proposal.

    trail.releaseNegatively();
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('paused'), { timeout: 15000 });
    expect(dispatched).toEqual([]);
    expect(model.errors).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    await model.close(); await f.close();
  }
}, 30000);

it('a kill after the proposal is durable but before the decision recovers it as not-dispatched with the raw record intact and zero dispatch', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('ask'), { autoRejectApproval: false });
  let requests = 0;
  const model = await openAiFixture(async (request) => {
    requests++;
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'docker build .' } }] };
    }
    return { text: '旧审批已拒绝，未执行。' };
  });
  try {
    const task = f.task('docker build .');
    await f.start(task, profile(model.baseUrl));
    const approvalId = await approvalIdFor(f, task.id);
    expect(dispatched).toEqual([]);
    expect(operationsOf(f, task.id)[0]).toMatchObject({ status: 'proposed' });

    const disk = new SqliteStore(f.file);
    const recovered = new AppState(disk, () => {});
    try {
      expect(recovered.getTask(task.id).status).toBe('recovering');
      const projection = recovered.snapshot().operations.filter((operation) => operation.taskId === task.id);
      expect(projection).toHaveLength(1);
      expect(projection[0]).toMatchObject({ status: 'failed', failureKind: 'not-dispatched', effects: 'none' });
      expect(operationNeedsVerification(projection[0]!)).toBe(false);
      expect(disk.list<OperationView>('operations').find((operation) => operation.taskId === task.id))
        .toMatchObject({ status: 'proposed' }); // The offline projection never rewrites the raw row.
      expect(recovered.snapshot().approvals).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(dispatched).toEqual([]); // No auto replay, no auto resume.
      expect(requests).toBe(1);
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

it('a kill after the allow decision is durable but before the executor keeps the raw running record and recovers as unknown without dispatch', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('ask'), { autoRejectApproval: false });
  const model = await openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command: 'docker build .' } }] };
    }
    return { text: '审批后中断，未执行。' };
  });
  try {
    const task = f.task('docker build .');
    const trail = loseAuditTrail(f, task.id, 'running', false);
    await f.start(task, profile(model.baseUrl));
    const approvalId = await approvalIdFor(f, task.id);
    await f.server.dispatch({ method: 'decide-approval', approvalId, approved: true });
    await vi.waitFor(() => expect(trail.lost).toHaveLength(1), { timeout: 15000 }); // The decided commit ack is lost.
    expect(dispatched).toEqual([]);
    expect(f.store.list<OperationView>('operations').find((operation) => operation.taskId === task.id))
      .toMatchObject({ status: 'running' }); // Raw row: allowed, executor never reached.

    const disk = new SqliteStore(f.file);
    const recovered = new AppState(disk, () => {});
    try {
      const projection = recovered.snapshot().operations.filter((operation) => operation.taskId === task.id);
      expect(projection).toHaveLength(1);
      expect(projection[0]).toMatchObject({ status: 'unknown' }); // Non-dispatch cannot be proven after allow.
      expect(operationNeedsVerification(projection[0]!)).toBe(true);
      expect(recovered.getTask(task.id).status).toBe('recovering');
      expect(recovered.snapshot().approvals).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(dispatched).toEqual([]);
    } finally { recovered.close(); disk.close(); }

    trail.releaseNegatively();
    await vi.waitFor(() => expect(f.state.getTask(task.id).status).toBe('paused'), { timeout: 15000 });
    expect(dispatched).toEqual([]);
    expect(model.errors).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    await model.close(); await f.close();
  }
}, 30000);
