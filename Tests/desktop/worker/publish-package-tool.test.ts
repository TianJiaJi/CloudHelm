import { expect, it, vi } from 'vitest';
import type { SafetyGate } from '@cloudhelm/application';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { createPublishPackageTool } from '../../../apps/desktop/src/worker/publish-package-tool.js';
import { operationToolResult, blockedOperationFeedback } from '../../../apps/desktop/src/worker/operation-feedback.js';
import type { RemoteToolDependencies } from '../../../apps/desktop/src/worker/remote-tool-dependencies.js';
import { buildPublishPlan } from '@cloudhelm/core';

function fixture() {
  const host: RuntimeHost = { id: 'host', label: 'fixture', address: '192.0.2.1', port: 22, username: 'user', auth: 'agent',
    status: 'connected', defaultMode: 'ask', protectedPaths: [], policyRevision: 1 };
  const gate = {} as SafetyGate;
  const scope: RemoteToolDependencies['scope'] = (_host, terminalId, cwd = '/') => ({ taskId: 'task', hostId: host.id, terminalId,
    terminalGeneration: 1, cwd, loginAs: host.username, runAs: host.username, policyRevision: 1, protectedPaths: [], allowedWorkingRoots: [], goal: 'publish' });
  const state = { binding: 'valid' };
  const params = { hostId: 'host', files: [{ path: '/opt/one.txt', content: 'one' }, { path: '/opt/two.txt', content: 'two' }] as const };
  const runOperation = vi.fn<RemoteToolDependencies['runOperation']>(async (actualGate, op) => {
    expect(actualGate).toBe(gate);
    let stdoutTail = '';
    if (op.kind === 'command' && op.publishRecipe) {
      const { input, phase } = op.publishRecipe;
      const plan = buildPublishPlan(input)!;
      stdoutTail = `${input.contentSha256}  ${plan.candidatePath}\n`;
      if (phase === 'commit') stdoutTail += `${input.contentSha256}  ${input.targetPath}\ncloudhelm-publish: cleanup ok\n`;
    }
    return operationToolResult({ operationId: op.id, status: 'succeeded', exitCode: 0, stdoutTail }, host.label, false);
  });
  const withPublishPackage = vi.fn<NonNullable<RemoteToolDependencies['withPublishPackage']>>(async (_host, _plan, signal, run) => run(signal));
  const ensureTerminal = vi.fn(async () => 'terminal');
  const deps = { hosts: [host], scope, selectElevation: async () => 'su', withPublishPackage, elevationBinding: () => state.binding,
    ensureTerminal, runOperation } as unknown as RemoteToolDependencies;
  return { params, state, withPublishPackage, runOperation, ensureTerminal,
    run: () => createPublishPackageTool(deps, gate).execute('origin', { ...params, files: [...params.files] }, undefined) };
}

it('freezes both files and all IDs before review, retains one terminal, and uses the existing gate for six distinct operations', async () => {
  const f = fixture();
  f.withPublishPackage.mockImplementationOnce(async (_host, plan, signal, run) => {
    expect(f.runOperation).not.toHaveBeenCalled();
    expect(f.ensureTerminal).not.toHaveBeenCalled();
    expect(plan.files.map((file) => file.path)).toEqual(['/opt/one.txt', '/opt/two.txt']);
    expect(plan.files.every(Object.isFrozen)).toBe(true);
    return run(signal);
  });
  expect((await f.run()).isError).toBe(false);
  expect(f.ensureTerminal).toHaveBeenCalledOnce();
  expect(f.runOperation.mock.calls.map(([, op]) => op.id)).toEqual(f.withPublishPackage.mock.calls[0]![1].files.flatMap((file) => file.operationIds));
  expect(f.runOperation.mock.calls.every(([, op]) => op.toolCallId === 'origin')).toBe(true);
});

it('sends nothing when preview was cancelled or the package loses its binding', async () => {
  const f = fixture();
  f.withPublishPackage.mockResolvedValueOnce(blockedOperationFeedback('origin', 'publish-package-cancelled', 'cancelled'));
  expect((await f.run()).isError).toBe(true);
  f.withPublishPackage.mockImplementationOnce(async (_host, _plan, signal, run) => { f.state.binding = 'stale'; return run(signal); });
  expect((await f.run()).details).toMatchObject({ code: 'publish-package-invalidated' });
  expect(f.runOperation).not.toHaveBeenCalled();
  expect(f.ensureTerminal).not.toHaveBeenCalled();
});

it.each(['failed', 'unknown'] as const)('sends no later item after a candidate is %s', async (status) => {
  const f = fixture();
  const ok = f.runOperation.getMockImplementation()!;
  f.runOperation.mockImplementation(async (...args) => args[1].kind === 'command'
    ? operationToolResult({ operationId: args[1].id, status, stdoutTail: '' }, 'host', false) : ok(...args));
  const reply = await f.run();
  expect(reply.isError).toBe(true);
  expect(f.runOperation).toHaveBeenCalledTimes(2);
  expect(reply.content.at(-1)?.text).toContain('后续项未派发');
});
