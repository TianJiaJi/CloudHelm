import { describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, ProposedOperation } from '@cloudhelm/core';
import { SafetyGate } from '../../packages/application/src/safety-gate.js';

const operation: ProposedOperation = { id: 'op', kind: 'command', command: 'rm -rf /srv/app/data', scope: {
  taskId: 'task', hostId: 'host', cwd: '/srv/app', runAs: 'deploy', terminalId: 'pty', terminalGeneration: 1,
  policyRevision: 1, allowedWorkingRoots: ['/srv/app'], protectedPaths: [], goal: 'Deploy service'
} };

function setup(options: { unreviewed: boolean; approve?: boolean; analyzerFails?: boolean; refuseAdmission?: boolean }) {
  const requestApproval = vi.fn((_request: ApprovalRequest) => Promise.resolve(options.approve ?? false));
  const evaluate = vi.fn(async () => 'deny' as const);
  const execute = vi.fn().mockResolvedValue({ operationId: 'op', status: 'succeeded', exitCode: 0, stdoutTail: '' });
  const decided: string[] = [];
  const gate = new SafetyGate({
    analyzer: { analyze: async (raw) => {
      if (options.analyzerFails) throw new Error('analyzer fixture failure');
      return { raw, calls: [{ name: 'rm', args: ['-rf', '/srv/app/data'], dynamic: false, redirects: false }],
        redirectTargets: [], hasExpansion: false, hasPipeline: false, hasCompound: false, hasRedirection: false, hasError: false };
    } },
    evaluator: { evaluate }, approvals: { requestApproval }, executor: { execute },
    audit: { proposed: async () => {}, decided: async (_id, decision) => { decided.push(decision.ruleId); }, completed: async () => {} },
    lease: { currentGeneration: () => 1, isAgentOwner: () => true },
    settings: () => ({ mode: 'ask', revision: 1 }),
    ...(options.refuseAdmission ? { admitsOperation: () => false } : {}),
    ...(options.unreviewed ? { unreviewed: () => true } : {})
  });
  return { gate, requestApproval, evaluate, execute, decided };
}

describe('SafetyGate unreviewed mode', () => {
  it('免审模式：跳过审批与复核，操作直接放行并执行', async () => {
    const fixture = setup({ unreviewed: true });
    const outcome = await fixture.gate.execute(operation);
    expect(outcome.decision).toMatchObject({ verdict: 'allow', ruleId: 'unreviewed-mode' });
    expect(outcome.decision.reason).toContain('原判定');
    expect(fixture.execute).toHaveBeenCalledOnce();
    expect(outcome.result).toMatchObject({ status: 'succeeded' });
    expect(fixture.requestApproval).not.toHaveBeenCalled();
    expect(fixture.evaluate).not.toHaveBeenCalled();
    expect(fixture.decided).toContain('unreviewed-mode');
  });

  it('未开启免审模式时保持完整审核链路：ask 走人工审批，拒绝即拦截', async () => {
    const fixture = setup({ unreviewed: false, approve: false });
    const outcome = await fixture.gate.execute(operation);
    expect(fixture.requestApproval).toHaveBeenCalledOnce();
    expect(outcome.decision.verdict).not.toBe('allow');
    expect(fixture.execute).not.toHaveBeenCalled();
  });

  it('免审模式在人工拒绝后依然放行：开关优先于审批结果', async () => {
    const fixture = setup({ unreviewed: true, approve: false });
    const outcome = await fixture.gate.execute(operation);
    expect(outcome.decision).toMatchObject({ verdict: 'allow', ruleId: 'unreviewed-mode' });
    expect(fixture.execute).toHaveBeenCalledOnce();
    expect(fixture.requestApproval).not.toHaveBeenCalled();
  });

  it('免审模式：分析器不可用或只读诊断限制也不产生拦截，操作直接派发', async () => {
    const fixture = setup({ unreviewed: true, analyzerFails: true, refuseAdmission: true });
    const outcome = await fixture.gate.execute(operation);
    expect(outcome.decision).toMatchObject({ verdict: 'allow', ruleId: 'unreviewed-mode' });
    expect(fixture.execute).toHaveBeenCalledOnce();
    expect(fixture.requestApproval).not.toHaveBeenCalled();
    expect(fixture.evaluate).not.toHaveBeenCalled();
  });
});
