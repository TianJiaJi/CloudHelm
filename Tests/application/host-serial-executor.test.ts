import { describe, expect, it, vi } from 'vitest';
import type { OperationResult, ProposedOperation } from '@cloudhelm/core';
import { operationNeedsVerification } from '@cloudhelm/contracts';
import { HostSerialExecutor } from '../../packages/application/src/host-serial-executor.js';

const operation: ProposedOperation = { id: 'one', kind: 'command', command: 'sleep 10', scope: {
  taskId: 'task', hostId: 'host', cwd: '/', runAs: 'user', terminalId: 'terminal', terminalGeneration: 1,
  policyRevision: 1, allowedWorkingRoots: ['/tmp'], protectedPaths: [], goal: 'Wait'
} };

describe('cross-task host write isolation', () => {
  it('does not retain a successful command with a completion promise as unresolved', async () => {
    const remoteCompletion = new Promise<'exited'>(() => {});
    const downstream = { execute: vi.fn().mockResolvedValueOnce({ operationId: 'one', status: 'succeeded', exitCode: 0,
      stdoutTail: '', remoteCompletion }).mockResolvedValue({ operationId: 'two', status: 'succeeded', stdoutTail: '' }) };
    const serial = new HostSerialExecutor(downstream);
    await serial.execute(operation, 'fingerprint');
    expect((await serial.execute({ ...operation, id: 'two' }, 'fingerprint')).status).toBe('succeeded');
    expect(downstream.execute).toHaveBeenCalledTimes(2);
  });

  it('does not retain a recognized read-only query with an unknown result as a write lock', async () => {
    const remoteCompletion = new Promise<'exited'>(() => {});
    const downstream = { execute: vi.fn().mockResolvedValueOnce({ operationId: 'one', status: 'unknown',
      stdoutTail: '', remoteCompletion }).mockResolvedValue({ operationId: 'two', status: 'succeeded', stdoutTail: '' }) };
    const serial = new HostSerialExecutor(downstream);
    await serial.execute(operation, 'fingerprint', undefined, { readOnly: true });
    expect((await serial.execute({ ...operation, id: 'two' }, 'fingerprint')).status).toBe('succeeded');
  });
  it('revalidates authorization after waiting for a host lock and never sends an expired queued operation', async () => {
    let finishFirst!: (result: OperationResult) => void;
    const firstResult = new Promise<OperationResult>((resolve) => { finishFirst = resolve; });
    const downstream = { execute: vi.fn().mockReturnValueOnce(firstResult)
      .mockResolvedValue({ operationId: 'later', status: 'succeeded', stdoutTail: '' }) };
    const serial = new HostSerialExecutor(downstream);
    const first = serial.execute(operation, 'first-fingerprint');
    await vi.waitFor(() => expect(downstream.execute).toHaveBeenCalledTimes(1), { timeout: 15000 });
    let authorized = true;
    const isAuthorized = vi.fn(() => authorized);
    const queued = serial.execute({ ...operation, id: 'queued', scope: { ...operation.scope, taskId: 'another-task' } },
      'queued-fingerprint', undefined, { isAuthorized });
    expect(isAuthorized).not.toHaveBeenCalled();
    expect(downstream.execute).toHaveBeenCalledTimes(1);
    authorized = false;
    finishFirst({ operationId: operation.id, status: 'succeeded', stdoutTail: '' });
    await first;
    expect(await queued).toMatchObject({ operationId: 'queued', status: 'failed', stdoutTail: expect.stringContaining('Authorization expired') });
    expect(isAuthorized).toHaveBeenCalledOnce();
    expect(downstream.execute).toHaveBeenCalledTimes(1);
    expect((await serial.execute({ ...operation, id: 'later' }, 'new-fingerprint', undefined, { isAuthorized: () => true })).status).toBe('succeeded');
    expect(downstream.execute).toHaveBeenCalledTimes(2);
    expect(downstream.execute.mock.calls.some(([request]) => request.id === 'queued')).toBe(false);
  });

  it('blocks another Agent write until a handed-over command is seen exiting', async () => {
    let finish!: (value: 'exited' | 'unknown') => void;
    const remoteCompletion = new Promise<'exited' | 'unknown'>((resolve) => { finish = resolve; });
    const downstream = { execute: vi.fn().mockResolvedValueOnce({ operationId: 'one', status: 'handed-over',
      stdoutTail: '', remoteCompletion }).mockResolvedValue({ operationId: 'two', status: 'succeeded', stdoutTail: '' }) };
    const serial = new HostSerialExecutor(downstream);
    await serial.execute(operation, 'fingerprint');
    const second = { ...operation, id: 'two' };
    expect((await serial.execute(second, 'fingerprint')).status).toBe('failed');
    expect(downstream.execute).toHaveBeenCalledOnce();
    finish('exited');
    await remoteCompletion;
    await Promise.resolve();
    expect((await serial.execute(second, 'fingerprint')).status).toBe('succeeded');
  });
  it('allows read-only reconciliation after restart but blocks writes until each unknown record is resolved', async () => {
    const downstream = { execute: vi.fn().mockResolvedValue({ operationId: 'inspection', status: 'succeeded', stdoutTail: '' }) };
    const serial = new HostSerialExecutor(downstream);
    serial.restore([{ id: 'previous-a', hostId: 'host' }, { id: 'previous-b', hostId: 'host' }]);
    expect((await serial.execute(operation, 'fingerprint')).status).toBe('failed');
    expect((await serial.execute(operation, 'fingerprint', undefined, { readOnly: true })).status).toBe('succeeded');
    expect(serial.reconcile('host', 'previous-a')).toBe(true);
    expect((await serial.execute(operation, 'fingerprint')).status).toBe('failed');
    expect(serial.reconcile('host', 'previous-b')).toBe(true);
    expect((await serial.execute(operation, 'fingerprint')).status).toBe('succeeded');
  });

  it('keeps three restored blockers until every outcome is resolved one at a time', async () => {
    const downstream = { execute: vi.fn().mockResolvedValue({ operationId: 'new', status: 'succeeded', stdoutTail: '' }) };
    const serial = new HostSerialExecutor(downstream);
    serial.restore(['a', 'b', 'c'].map((id) => ({ id, hostId: 'host' })));
    for (const id of ['a', 'b', 'c']) {
      expect((await serial.execute({ ...operation, id: 'new' }, 'fingerprint'))).toMatchObject({
        status: 'failed', effects: 'none', failureKind: 'unresolved-prior-operation' });
      expect(serial.reconcile('host', id)).toBe(true);
    }
    expect(downstream.execute).not.toHaveBeenCalled();
    expect((await serial.execute({ ...operation, id: 'new' }, 'fingerprint')).status).toBe('succeeded');
    expect(downstream.execute).toHaveBeenCalledOnce();
  });

  it('lets writes through a restored lock only when unreviewed mode explicitly allows it, while keeping the bookkeeping', async () => {
    const downstream = { execute: vi.fn().mockResolvedValue({ operationId: 'write', status: 'succeeded', stdoutTail: '' }) };
    const serial = new HostSerialExecutor(downstream, { allowUnresolvedWrites: true });
    serial.restore([{ id: 'previous-unknown', hostId: 'host' }]);
    expect((await serial.execute({ ...operation, id: 'write' }, 'fingerprint')).status).toBe('succeeded');
    expect(downstream.execute).toHaveBeenCalledOnce();
    // A background-job stop is not refused either: the bypass covers canControlOperation.
    expect(serial.canControlOperation('host', 'unrelated-stop')).toBe(true);
    // The unresolved record survives the bypass: hasPendingOrUnresolved and reconcile stay truthful.
    expect(serial.hasPendingOrUnresolved('host')).toBe(true);
    expect(serial.reconcile('host', 'previous-unknown')).toBe(true);
    expect(serial.hasPendingOrUnresolved('host')).toBe(false);
  });

  it('does not release a running command when an inspection fails or becomes unknown', async () => {
    let finish!: (value: 'exited' | 'unknown') => void;
    const remoteCompletion = new Promise<'exited' | 'unknown'>((resolve) => { finish = resolve; });
    const downstream = { execute: vi.fn()
      .mockResolvedValueOnce({ operationId: 'one', status: 'handed-over', stdoutTail: '', remoteCompletion })
      .mockRejectedValueOnce(new Error('inspection disconnected'))
      .mockResolvedValue({ operationId: 'later', status: 'succeeded', stdoutTail: '' }) };
    const serial = new HostSerialExecutor(downstream);
    await serial.execute(operation, 'fingerprint');
    await expect(serial.execute({ ...operation, id: 'inspection' }, 'fingerprint', undefined, { readOnly: true })).rejects.toThrow('disconnected');
    expect(serial.reconcile('host', 'inspection')).toBe(true);
    expect(serial.reconcile('host', 'one')).toBe(false);
    expect((await serial.execute({ ...operation, id: 'later' }, 'fingerprint')).status).toBe('failed');
    finish('unknown');
    await remoteCompletion;
    expect(serial.reconcile('host', 'one')).toBe(true);
    expect((await serial.execute({ ...operation, id: 'later' }, 'fingerprint')).status).toBe('succeeded');
  });
});

it('blocks writes after partial failure while allowing verification, then releases only through reconciliation', async () => {
  const downstream = { execute: vi.fn().mockResolvedValueOnce({ operationId: 'one', status: 'failed', effects: 'possible', stdoutTail: 'partial write' })
    .mockResolvedValue({ operationId: 'check', status: 'succeeded', stdoutTail: '' }) };
  const serial = new HostSerialExecutor(downstream);
  await serial.execute(operation, 'fingerprint');
  expect(await serial.execute({ ...operation, id: 'retry' }, 'fingerprint')).toMatchObject({ status: 'failed', effects: 'none' });
  await serial.execute({ ...operation, id: 'check' }, 'fingerprint', undefined, { readOnly: true });
  expect(downstream.execute).toHaveBeenCalledTimes(2);
  expect(serial.reconcile('host', 'one')).toBe(true);
  await serial.execute({ ...operation, id: 'new-action' }, 'fingerprint');
  expect(downstream.execute).toHaveBeenCalledTimes(3);
});

it('retains a write lock when a stopped process later exits with partial effects', async () => {
  let finish!: (value: 'exited' | 'unknown') => void;
  const remoteCompletion = new Promise<'exited' | 'unknown'>((resolve) => { finish = resolve; });
  const serial = new HostSerialExecutor({ execute: vi.fn().mockResolvedValue({ operationId: 'one', status: 'unknown', stdoutTail: '', remoteCompletion }) });
  await serial.execute(operation, 'fingerprint');
  finish('exited');
  serial.observe('host', { operationId: 'one', status: 'failed', effects: 'possible', exitCode: 130, stdoutTail: '' });
  await remoteCompletion;
  expect(await serial.execute({ ...operation, id: 'retry' }, 'fingerprint')).toMatchObject({ status: 'failed', effects: 'none' });
  expect(serial.reconcile('host', 'one')).toBe(true);
});

it('keeps one unresolved verdict for a failure whose effects were never classified', async () => {
  // Runtime and restart must agree: only an explicit effects:'none' releases the lock,
  // so a failure without effect evidence still holds it before and after recovery.
  const downstream = { execute: vi.fn().mockResolvedValueOnce({ operationId: 'one', status: 'failed', stdoutTail: '' })
    .mockResolvedValue({ operationId: 'two', status: 'succeeded', stdoutTail: '' }) };
  const serial = new HostSerialExecutor(downstream);
  const result = await serial.execute(operation, 'fingerprint');
  expect(result.status).toBe('failed');
  expect(result.effects).toBeUndefined();
  expect(await serial.execute({ ...operation, id: 'retry' }, 'fingerprint'))
    .toMatchObject({ status: 'failed', failureKind: 'unresolved-prior-operation' });
  // The persisted view of the same fact is unresolved too (contracts rule).
  expect(operationNeedsVerification({ readOnly: false, status: 'failed', effects: undefined })).toBe(true);
  expect(serial.reconcile('host', 'one')).toBe(true);
  expect((await serial.execute({ ...operation, id: 'after-review' }, 'fingerprint')).status).toBe('succeeded');
});

it('names a live background job as a running resource instead of an unknown outcome', async () => {
  // A live completion promise means the background job is still running.
  const remoteCompletion = new Promise<'exited' | 'unknown'>(() => {});
  const downstream = { execute: vi.fn()
    .mockResolvedValueOnce({ operationId: 'bg', status: 'handed-over', stdoutTail: '', remoteCompletion })
    .mockResolvedValue({ operationId: 'later', status: 'succeeded', stdoutTail: '' }) };
  const serial = new HostSerialExecutor(downstream);
  const background: ProposedOperation = { ...operation, id: 'bg', executionMode: 'background' };
  await serial.execute(background, 'fingerprint');
  const blocked = await serial.execute({ ...operation, id: 'write' }, 'fingerprint');
  expect(blocked).toMatchObject({ status: 'failed', effects: 'none', failureKind: 'unresolved-prior-operation' });
  expect(blocked.stdoutTail).toContain('still running in the background');
  expect(blocked.stdoutTail).toContain('bg');
  // Marking a command background never releases the host write lock on its own...
  expect(blocked.status).toBe('failed');
  // ...and a live completion cannot be reconciled away while it may still report an exit.
  expect(serial.canReconcile('host', 'bg')).toBe(false);
  // ...and read-only inspection is still allowed while it runs.
  expect((await serial.execute({ ...operation, id: 'read' }, 'fingerprint', undefined, { readOnly: true })).status).toBe('succeeded');
  serial.observe('host', { operationId: 'bg', status: 'unknown', stdoutTail: '' });
  const verified = await serial.execute({ ...operation, id: 'after' }, 'fingerprint');
  expect(verified.stdoutTail).toContain('unresolved remote outcome');
  // After a late transport observation the outcome is unknown and may be reconciled.
  expect(serial.canReconcile('host', 'bg')).toBe(true);
  expect(serial.reconcile('host', 'bg')).toBe(true);
});
