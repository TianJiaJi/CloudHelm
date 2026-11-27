import { expect, it, vi } from 'vitest';
import { TerminalManager } from '@cloudhelm/application';
import type { ProposedOperation } from '@cloudhelm/core';
import type { TaskView } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { TaskRunner, type TaskSignals } from './task-runner-fixture.js';
import { fixtureMessageText, openAiFixture } from './openai-sse-fixture.js';

it('settles an adjudication-required receipt through an explicit same-model re-proposal', async () => {
  let confirmed = false;
  const fixture = await openAiFixture(async (request) => {
    const transcript = request.messages.map(fixtureMessageText).join('\n');
    const reference = [...transcript.matchAll(/裁决引用: ([0-9a-f-]{36})/gu)].at(-1)?.[1];
    if (reference && !confirmed) {
      confirmed = true;
      return { calls: [{ id: 'confirm', name: 'manage_service', arguments: { hostId: 'host', unit: 'custom.service', action: 'restart',
        adjudications: [{ adjudicationId: reference, confirmed: true, basis: ['用户在任务目标中明确要求重启该服务'] }] } }] };
    }
    if (confirmed) return { text: '已确认执行并完成检查。' };
    return { calls: [{ id: 'propose', name: 'manage_service', arguments: { hostId: 'host', unit: 'custom.service', action: 'restart' } }] };
  });
  const host: RuntimeHost = { id: 'host', label: '测试主机', address: '192.0.2.1', port: 22,
    username: 'deploy', auth: 'agent', status: 'connected', defaultMode: 'ai-review', protectedPaths: [], policyRevision: 1 };
  const task: TaskView = { id: 'self-adjudication-task', goal: '重启服务', hostIds: ['host'], localScopes: [],
    provider: 'cloudhelm-custom', modelId: 'fixture', status: 'draft', requestCount: 0, requestLimit: 10,
    createdAt: 1, updatedAt: 1, reviewModesByHost: { host: 'ai-review' }, reviewRevision: 1 };
  const terminal = new TerminalManager({ data() {}, state() {} });
  const events: Parameters<TaskSignals['event']>[0][] = [];
  let queryCalls = 0;
  const execute = vi.fn(async (operation: ProposedOperation) => {
    if (operation.kind === 'command' && operation.command.startsWith('systemctl show')) {
      queryCalls += 1;
      return { operationId: operation.id, status: 'succeeded' as const, exitCode: 0,
        stdoutTail: `Id=custom.service\nLoadState=loaded\nActiveState=active\nSubState=running\nResult=success\nExecMainCode=0\nExecMainStatus=0\nInvocationID=inv-000${queryCalls}\nJob=\nCanStart=yes\nNeedDaemonReload=no` };
    }
    return { operationId: operation.id, status: 'succeeded' as const, exitCode: 0, stdoutTail: 'ok' };
  });
  const requestApproval = vi.fn(async () => true);
  const runner = new TaskRunner(task, [host], { provider: 'cloudhelm-custom', modelId: 'fixture',
    apiKey: 'test-key', baseUrl: fixture.baseUrl }, [], terminal, { execute },
    async () => terminal.open(host.id, { execute: vi.fn(), write() {}, close() {}, resize() {}, onExit() {}, onData() {}, onClose() {} },
      task.id, '/srv/app'),
    { event: (event) => events.push(structuredClone(event)), requestApproval, cancelApproval() {} });
  try {
    await runner.start();
    const operations = events.filter((event) => event.type === 'operation').map((event) => event.value);
    expect(operations.find((operation) => operation.ruleId === 'adjudication-required'))
      .toMatchObject({ status: 'denied', manualReviewAvailable: false });
    expect(operations.filter((operation) => operation.ruleId === 'self-adjudication-confirmed').at(-1))
      .toMatchObject({ status: 'succeeded' });
    const restarts = execute.mock.calls.filter(([operation]) => operation.kind === 'command'
      && operation.command === 'systemctl restart -- custom.service');
    expect(restarts).toHaveLength(1);
    expect(restarts[0]![0]).toMatchObject({ serviceUnit: 'custom.service' });
    expect(execute).toHaveBeenCalledTimes(4);
    expect(requestApproval).not.toHaveBeenCalled();
    expect(fixture.requests).toHaveLength(3);
    expect(fixture.requests.every((request) => !request.review)).toBe(true);
    expect(fixture.errors).toEqual([]);
  } finally { runner.pause(); await fixture.close(); }
});
