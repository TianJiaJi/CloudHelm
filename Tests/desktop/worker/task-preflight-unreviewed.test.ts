import { expect, it } from 'vitest';
import { BashAnalyzer } from '@cloudhelm/adapters';
import { operationIntentKey, type ProposedOperation } from '@cloudhelm/core';
import type { OperationView } from '@cloudhelm/contracts';

/** 免审模式必须同样作用于预检层：本文件先设置 CLOUDHELM_UNREVIEWED=1，
 * 再动态导入读取该常量的 worker 模块。常规预检拦截由 security 系列测试覆盖。 */
process.env.CLOUDHELM_UNREVIEWED = '1';
const { taskOperationPreflight } = await import('../../../apps/desktop/src/worker/task-operation-preflight.js');

const analyzer = new BashAnalyzer();
const base: ProposedOperation = { id: 'new-write', kind: 'command', command: 'mkdir -p /tmp/unreviewed-preflight', scope: {
  taskId: 'task', hostId: 'host', cwd: '/tmp', runAs: 'user', terminalId: 'terminal', terminalGeneration: 1,
  policyRevision: 1, allowedWorkingRoots: ['/tmp'], protectedPaths: [], goal: '免审预检'
} };
const view = (over: Partial<OperationView>): OperationView => ({ id: 'prior', taskId: 'task', hostId: 'host',
  kind: 'command', preview: base.command, status: 'succeeded', readOnly: false, createdAt: 1,
  intentKey: operationIntentKey(base), ...over });

it('does not refuse a re-proposal that a prior AI review denied while unreviewed mode is enabled', async () => {
  const denied = view({ id: 'denied-op', status: 'denied', ruleId: 'ai-review-deny' });
  const result = await taskOperationPreflight(base, { analyzer, operations: () => [denied], replayProtected: new Set() });
  expect('operation' in result).toBe(true);
});

it('does not refuse a replay-protected write while unreviewed mode is enabled', async () => {
  const succeeded = view({ id: 'prior-write' });
  const result = await taskOperationPreflight(base, { analyzer, operations: () => [succeeded],
    replayProtected: new Set(['prior-write']) });
  expect('operation' in result).toBe(true);
});

it('does not refuse a sudo status probe while unreviewed mode is enabled', async () => {
  const probe: ProposedOperation = { ...base, command: 'sudo -n true' };
  const result = await taskOperationPreflight(probe, { analyzer, operations: () => [], replayProtected: new Set() });
  expect('operation' in result).toBe(true);
});
