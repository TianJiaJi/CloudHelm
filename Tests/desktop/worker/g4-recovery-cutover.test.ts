// G4-05：恢复与停用演练。换路线（重连/换任务/换身份）不能绕过同风险域写锁；
// 未知结果的风险接受不把 unknown 改写成成功，也不自动批准下一操作；
// 更新版本数据（v17 副本）在旧构建下拒绝进入可写，审计与未决账原样保留。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { LATEST_SCHEMA_VERSION, SqliteStore, SshCommandTerminal, SshTransport } from '@cloudhelm/adapters';
import { operationNeedsVerification, type OperationView } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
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

function writeModel(command: string, reply: string) {
  return openAiFixture(async (request) => {
    if (request.messages.every((message) => message.tool_call_id !== 'run')) {
      return { calls: [{ id: 'run', name: 'shell', arguments: { action: 'exec',  hostId: 'host', command } }] };
    }
    return { text: reply };
  });
}

it('route changes do not bypass the host write lock: reconnect, a new task and a new agent identity stay blocked until explicit reconciliation', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('permissive'));
  const models: Array<Awaited<ReturnType<typeof openAiFixture>>> = [];
  try {
    const modelA = await writeModel('touch /tmp/g4-route-a', '结果未知，已暂停。');
    models.push(modelA);
    const taskA = f.task('touch /tmp/g4-route-a');
    await f.start(taskA, profile(modelA.baseUrl));
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
    dispatched[0]!.exit(undefined); // The connection died mid-flight; the outcome stays unknown.
    await vi.waitFor(() => expect(operationsOf(f, taskA.id)[0]).toMatchObject({ status: 'unknown' }), { timeout: 15000 });
    await vi.waitFor(() => expect(f.state.getTask(taskA.id).status).toBe('paused'), { timeout: 15000 });

    // A brand-new task over a rebuilt connection proposes a write in the same risk domain.
    const modelB = await writeModel('touch /tmp/g4-route-b', '存在未决操作，写被拒绝。');
    models.push(modelB);
    const taskB = f.task('touch /tmp/g4-route-b');
    await f.start(taskB, profile(modelB.baseUrl));
    await vi.waitFor(() => expect(operationsOf(f, taskB.id)[0]).toMatchObject({ failureKind: 'unresolved-prior-operation' }), { timeout: 15000 });
    expect(dispatched).toHaveLength(1); // The write never reached the transport.

    // A different agent identity is not a bypass either.
    const modelC = await writeModel('touch /tmp/g4-route-c', '换身份同样被拒。');
    models.push(modelC);
    const taskC = f.task('touch /tmp/g4-route-c');
    await f.start(taskC, profile(modelC.baseUrl));
    await vi.waitFor(() => expect(operationsOf(f, taskC.id)[0]).toMatchObject({ failureKind: 'unresolved-prior-operation' }), { timeout: 15000 });
    expect(dispatched).toHaveLength(1);

    // Read-only verification stays available while the write lock holds.
    const modelD = await writeModel('df -h', '磁盘已检查。');
    models.push(modelD);
    const taskD = f.task('df -h');
    await f.start(taskD, profile(modelD.baseUrl));
    await vi.waitFor(() => expect(dispatched).toHaveLength(2), { timeout: 15000 });
    expect(dispatched[1]!.command).toBe('df -h');
    dispatched[1]!.exit(0);
    await vi.waitFor(() => expect(f.state.getTask(taskD.id).status).toBe('answered'), { timeout: 15000 });

    // Explicit reconciliation is the only release, and it releases exactly one new write.
    const accepted = f.state.acceptOperationRisk(operationsOf(f, taskA.id)[0]!.id, '只读核验后人工接管未知结果。', Date.now());
    await f.server.dispatch({ method: 'commit-operation-risk', operation: structuredClone(accepted) });
    const modelE = await writeModel('touch /tmp/g4-route-released', '已执行。');
    models.push(modelE);
    const taskE = f.task('touch /tmp/g4-route-released');
    await f.start(taskE, profile(modelE.baseUrl));
    await vi.waitFor(() => expect(dispatched).toHaveLength(3), { timeout: 15000 });
    expect(dispatched[2]!.command).toBe('touch /tmp/g4-route-released');
    dispatched[2]!.exit(0);
    await vi.waitFor(() => expect(f.state.getTask(taskE.id).status).toBe('answered'), { timeout: 15000 });
    expect(dispatched.filter((item) => item.command === 'touch /tmp/g4-route-a')).toHaveLength(1); // Never replayed.
    expect(models.flatMap((item) => item.errors)).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    for (const item of models) await item.close();
    await f.close();
  }
}, 30000);

it('an accepted unknown outcome stays unknown and never auto-approves the next operation: the follow-up write gets its own independent review', async () => {
  const { dispatched } = mockTransport();
  const f = await securityWorker(hostOf('ask'), { autoRejectApproval: false });
  const models: Array<Awaited<ReturnType<typeof openAiFixture>>> = [];
  try {
    const modelA = await writeModel('docker build .', '结果未知，已暂停。');
    models.push(modelA);
    const taskA = f.task('docker build .');
    await f.start(taskA, profile(modelA.baseUrl));
    const approvalA = await approvalIdFor(f, taskA.id);
    await f.server.dispatch({ method: 'decide-approval', approvalId: approvalA, approved: true });
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 15000 });
    dispatched[0]!.exit(undefined); // Handed over, then the outcome could not be observed.
    await vi.waitFor(() => expect(operationsOf(f, taskA.id)[0]).toMatchObject({ status: 'unknown' }), { timeout: 15000 });
    await vi.waitFor(() => expect(f.state.getTask(taskA.id).status).toBe('paused'), { timeout: 15000 });

    const opA = operationsOf(f, taskA.id)[0]!;
    const accepted = f.state.acceptOperationRisk(opA.id, '人工只读核验后接受未知结果。', Date.now());
    expect(accepted.status).toBe('unknown'); // Reconciliation never converts unknown into success.
    expect(accepted.reconciledAt).toBeGreaterThan(0);
    expect(accepted.reconciliation?.kind).toBe('risk-accepted');
    expect(operationNeedsVerification(accepted)).toBe(false);
    await f.server.dispatch({ method: 'commit-operation-risk', operation: structuredClone(accepted) });

    // A new proposal on the same host goes through its own review and inherits nothing.
    const modelB = await writeModel('docker run app:latest', '已执行。');
    models.push(modelB);
    const taskB = f.task('docker run app:latest');
    await f.start(taskB, profile(modelB.baseUrl));
    const approvalB = await approvalIdFor(f, taskB.id);
    expect(approvalB).not.toBe(approvalA);
    expect(dispatched).toHaveLength(1); // The reconciliation auto-approved nothing.
    await f.server.dispatch({ method: 'decide-approval', approvalId: approvalB, approved: true });
    await vi.waitFor(() => expect(dispatched).toHaveLength(2), { timeout: 15000 });
    expect(dispatched[1]!.command).toBe('docker run app:latest');
    dispatched[1]!.exit(0);
    await vi.waitFor(() => expect(f.state.getTask(taskB.id).status).toBe('answered'), { timeout: 15000 });

    // The settled account: the original stays unknown with its acceptance, the new one succeeded once.
    expect(operationsOf(f, taskA.id)[0]).toMatchObject({ status: 'unknown', reconciledAt: accepted.reconciledAt });
    expect(operationsOf(f, taskB.id)[0]).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(models.flatMap((item) => item.errors)).toEqual([]);
  } finally {
    for (const item of dispatched) item.exit(0);
    for (const item of models) await item.close();
    await f.close();
  }
}, 30000);

it('a database from a newer build is refused read-write and left untouched: audit and pending accounts survive the failed downgrade', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cloudhelm-g4-v17-'));
  const file = join(root, 'newer-build.sqlite');
  try {
    const store = new SqliteStore(file);
    store.put('tasks', 'task-pending', { id: 'task-pending', status: 'paused', goal: 'g4 v17 drill' });
    store.put('operations', 'op-pending', { id: 'op-pending', taskId: 'task-pending', hostId: 'host', kind: 'command', status: 'unknown' });
    store.close();
    const newer = LATEST_SCHEMA_VERSION + 1;
    const bump = new Database(file);
    bump.exec(`INSERT INTO schema_migrations(version, applied_at) VALUES (${newer}, unixepoch())`);
    bump.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    bump.close();

    const refusal = /newer than this build supports/;
    expect(() => new SqliteStore(file)).toThrow(refusal);
    expect(() => new SqliteStore(file)).toThrow(refusal); // The refusal is stable, never a silent rebuild.

    const untouched = new Database(file, { readonly: true });
    try {
      expect(untouched.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: newer });
      const task = JSON.parse((untouched.prepare("SELECT value FROM records WHERE bucket = 'tasks' AND id = 'task-pending'").get() as { value: string }).value);
      const operation = JSON.parse((untouched.prepare("SELECT value FROM records WHERE bucket = 'operations' AND id = 'op-pending'").get() as { value: string }).value);
      expect(task).toMatchObject({ id: 'task-pending', status: 'paused' });
      expect(operation).toMatchObject({ id: 'op-pending', status: 'unknown' }); // The pending account was neither migrated away nor erased.
    } finally { untouched.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
