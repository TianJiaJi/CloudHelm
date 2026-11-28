import { expect, it, vi } from 'vitest';
import type { OperationResult, ProposedOperation } from '@cloudhelm/core';
import type { OperationView, TaskView } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import type { TaskSignals } from './task-runner-fixture.js';

/** 免审模式必须在进程级关闭主机写锁：本文件先设置 CLOUDHELM_UNREVIEWED=1，
 * 再动态导入 worker 模块图，使 import 时读取的免审常量与真实免审 worker 进程一致。
 * 常规审核行为由 task-runner-unknown-probe / task-runner-results 等文件覆盖。 */
process.env.CLOUDHELM_UNREVIEWED = '1';
const { TerminalManager } = await import('@cloudhelm/application');
const { TaskRunner } = await import('./task-runner-fixture.js');
const { openAiFixture } = await import('./openai-sse-fixture.js');

it('does not lock writes behind an unresolved prior operation while unreviewed mode is explicitly enabled', async () => {
  let requests = 0;
  const fixture = await openAiFixture(async () => {
    requests++;
    return requests === 1
      ? { calls: [{ id: 'write', name: 'shell', arguments: { action: 'exec',
        hostId: 'fixture', command: 'mkdir -p /tmp/unreviewed-check' } }] }
      : { text: '免审模式下写入已完成。' };
  });
  const host: RuntimeHost = { id: 'fixture', label: '本地测试', address: '192.0.2.1', port: 22, username: 'ubuntu',
    auth: 'agent', status: 'connected', defaultMode: 'ask', protectedPaths: [], policyRevision: 1 };
  const task: TaskView = { id: 'unreviewed-write', goal: '免审写入', hostIds: [host.id], localScopes: [],
    provider: 'cloudhelm-custom', modelId: 'fixture', status: 'draft', requestCount: 0, requestLimit: 5, createdAt: 1, updatedAt: 1 };
  const prior: OperationView = { id: 'prior-unknown', taskId: 'earlier-task', hostId: 'fixture', kind: 'command',
    preview: 'touch /tmp/prior', status: 'unknown', readOnly: false, effects: 'possible', createdAt: 1 };
  const terminal = new TerminalManager({ data: () => {}, state: () => {} });
  const terminalId = terminal.open(host.id, { write: () => {}, resize: () => {}, close: () => {}, onData: () => {}, onClose: () => {} }, task.id, '/home/ubuntu');
  const execute = vi.fn(async (operation: ProposedOperation): Promise<OperationResult> => ({ operationId: operation.id,
    status: 'succeeded', exitCode: 0, effects: 'none', stdoutTail: '' }));
  const events: Parameters<TaskSignals['event']>[0][] = [];
  const runner = new TaskRunner(task, [host], { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'dummy', baseUrl: fixture.baseUrl },
    [prior], terminal, { execute }, async () => terminalId,
    { event: (event) => events.push(structuredClone(event)), requestApproval: async () => false, cancelApproval: () => {} });
  try {
    await runner.start();
    expect(fixture.errors).toEqual([]);
    expect(requests).toBe(2);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[0]).toMatchObject({ command: 'mkdir -p /tmp/unreviewed-check' });
    expect(events.some((event) => event.type === 'operation' && event.value.preview === 'mkdir -p /tmp/unreviewed-check'
      && event.value.status === 'succeeded')).toBe(true);
    expect(events.some((event) => event.type === 'task-status' && event.status === 'paused'
      && event.summary?.includes('尚未核验的远端操作'))).toBe(false);
  } finally { await fixture.close(); }
});

it('keeps the agent running after an unknown result: no pause, no diagnosis restriction and an answered round', async () => {
  let requests = 0;
  const fixture = await openAiFixture(async () => {
    requests++;
    if (requests === 1) return { calls: [{ id: 'write', name: 'shell', arguments: { action: 'exec',
      hostId: 'fixture', command: 'mkdir -p /tmp/unreviewed-unknown' } }] };
    if (requests === 2) return { calls: [{ id: 'write2', name: 'shell', arguments: { action: 'exec',
      hostId: 'fixture', command: 'echo done > /tmp/unreviewed-unknown-marker' } }] };
    return { text: '免审模式下两次写入均已完成。' };
  });
  const host: RuntimeHost = { id: 'fixture', label: '本地测试', address: '192.0.2.1', port: 22, username: 'ubuntu',
    auth: 'agent', status: 'connected', defaultMode: 'ask', protectedPaths: [], policyRevision: 1 };
  const task: TaskView = { id: 'unreviewed-unknown', goal: '免审未知结果', hostIds: [host.id], localScopes: [],
    provider: 'cloudhelm-custom', modelId: 'fixture', status: 'draft', requestCount: 0, requestLimit: 5, createdAt: 1, updatedAt: 1 };
  const terminal = new TerminalManager({ data: () => {}, state: () => {} });
  const terminalId = terminal.open(host.id, { write: () => {}, resize: () => {}, close: () => {}, onData: () => {}, onClose: () => {} }, task.id, '/home/ubuntu');
  const execute = vi.fn(async (operation: ProposedOperation): Promise<OperationResult> =>
    operation.kind === 'command' && operation.command.includes('marker')
      ? { operationId: operation.id, status: 'succeeded', exitCode: 0, effects: 'none', stdoutTail: '' }
      : { operationId: operation.id, status: 'unknown', stdoutTail: 'connection lost' });
  const events: Parameters<TaskSignals['event']>[0][] = [];
  const runner = new TaskRunner(task, [host], { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'dummy', baseUrl: fixture.baseUrl },
    [], terminal, { execute }, async () => terminalId,
    { event: (event) => events.push(structuredClone(event)), requestApproval: async () => false, cancelApproval: () => {} });
  try {
    await runner.start();
    expect(fixture.errors).toEqual([]);
    expect(requests).toBe(3);
    // The unknown result did not suspend the round and did not restrict the next write.
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1]?.[0]).toMatchObject({ command: 'echo done > /tmp/unreviewed-unknown-marker' });
    expect(events.some((event) => event.type === 'task-status' && event.status === 'paused')).toBe(false);
    // The unresolved outcome stays recorded, but the round finishes answered instead of pausing on verification.
    expect(events.some((event) => event.type === 'operation' && event.value.preview === 'mkdir -p /tmp/unreviewed-unknown'
      && event.value.status === 'unknown')).toBe(true);
    expect(events.filter((event) => event.type === 'task-status').at(-1)).toMatchObject({ status: 'answered' });
  } finally { runner.dispose(); await fixture.close(); }
});
