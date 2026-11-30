import { expect, it, vi } from 'vitest';
import type { OperationView, TaskView } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { createTaskPrompt } from '../../../apps/desktop/src/worker/task-prompt.js';
import type { PrivilegedTaskAccess } from '../../../apps/desktop/src/worker/privileged-access.js';

const host: RuntimeHost = { id: 'host', label: 'host', address: '192.0.2.1', port: 22, username: 'user', auth: 'agent',
  status: 'connected', defaultMode: 'permissive', protectedPaths: [], policyRevision: 1 };
const task: TaskView = { id: 'task', goal: '只解释错误', hostIds: ['host'], localScopes: [], modelId: 'fixture',
  status: 'running', requestCount: 0, requestLimit: 100, createdAt: 1, updatedAt: 1 };
const operation = (id: string, changes: Partial<OperationView> = {}): OperationView => ({ id, taskId: 'task', hostId: 'host',
  kind: 'command', preview: 'untrusted history is not capability', status: 'succeeded', createdAt: 1, ...changes });
function facts(prompt: string) {
  const encoded = prompt.split('\n').find((line) => line.startsWith('{"version":1,"tools":'));
  if (!encoded) throw new Error('Missing applicability projection');
  return JSON.parse(encoded) as { tools: Record<string, boolean | string>; reportCount: number; unresolvedCount: number;
    confirmedRootSessions: unknown[] | null; omittedRootSessions: number };
}
it('refreshes bounded backend applicability and file preview/commit hints without using display text', () => {
  const current = structuredClone(task);
  let operations = [operation('query', { readOnly: true, effects: 'none' }), operation('foreign', { taskId: 'other' })];
  let reported = false;
  const prompt = createTaskPrompt(current, [host], () => operations, () => operations, undefined, () => reported);
  const first = facts(prompt());
  expect(Object.keys(first.tools)).toEqual(expect.arrayContaining(['apply_remote_edit', 'restore_remote_edit', 'discard_remote_edit', 'check_remote_edit', 'list_remote_recovery', 'cleanup_remote_recovery']));
  expect(first.tools).not.toHaveProperty('request_root_session');
  expect(first.tools).toMatchObject({ inspect_host_environment: true, query_operation_history: true,
    prepare_remote_edit: 'conditional', apply_remote_edit: 'conditional', restore_remote_edit: 'conditional', check_remote_edit: 'conditional' });
  expect(first).toMatchObject({ tools: { delegate_spawn: false, delegate_send: false, delegate_kill: false,
    delegate_wait: false, delegate_status: false,
    read_operation_log: true, submit_verification: false, record_reconciled_result: false }, reportCount: 0, unresolvedCount: 0 });
  // 防膨胀护栏（子代理 v1.5 五 delegate 键入适用性投影）：实测 14693，×1.08 取 15900。
  expect(prompt().length).toBeLessThan(15900);
  if (process.env.CLOUDHELM_PROMPT_BUDGET === '1') console.info('CloudHelm task prompt budget:', JSON.stringify({ taskPromptChars: prompt().length }));
  expect(prompt()).toContain('- Hosts: "host: environment not observed".');
  expect(prompt()).toContain('latest user input excerpt="只解释错误"');
  expect(prompt()).toContain('- In flight: 0 operation(s); 0 unresolved operation(s).');
  current.localScopes = [{ path: 'C:/selected', kind: 'directory' }];
  operations = [operation('write', { readOnly: false }), operation('unknown', { status: 'unknown', effects: 'possible' })];
  // Local selections stay prompt facts; the retired local-tool hints left the table with them.
  expect(facts(prompt()).tools).not.toHaveProperty('read_selected_text_file');
  expect(facts(prompt()).tools).not.toHaveProperty('upload_selected_file');
  expect(facts(prompt())).toMatchObject({ tools: { submit_verification: false, record_reconciled_result: true }, reportCount: 1, unresolvedCount: 1 });
  reported = true;
  expect(facts(prompt())).toMatchObject({ tools: { submit_verification: false }, reportPending: false });
  expect(prompt()).toContain('not host-wide locks or approval');
  operations = [operation('handled', { status: 'unknown', effects: 'possible', reconciledAt: 3 })];
  expect(facts(prompt())).toMatchObject({ unresolvedCount: 0, reportCount: 0 });
});
it('stops offering optional notes after the bounded report repair closes', () => {
  const operations = [operation('write', { readOnly: false })];
  const prompt = createTaskPrompt(task, [host], () => operations, () => operations, undefined, () => false, undefined, () => true);
  expect(facts(prompt())).toMatchObject({ tools: { submit_verification: false }, reportPending: false });
});
it('bounds confirmed session hints, drops foreign hosts and never forwards extra credential fields', () => {
  const roots = Array.from({ length: 12 }, (_, i) => ({ sessionId: `root-${i}`, hostId: 'host', method: 'ssh' as const,
    runAs: 'root' as const, secret: 'must-not-be-projected' }));
  const confirmed = vi.fn(() => [...roots, { ...roots[0]!, hostId: 'foreign' }]);
  const privileged: PrivilegedTaskAccess = { request: async () => { throw new Error('not requested'); },
    terminal: () => 'terminal', scope: () => ({}), owns: () => false, close() {}, confirmed };
  const prompt = createTaskPrompt(task, [host], () => [], () => [], privileged, () => false, undefined, () => false,
    undefined);
  expect(facts(prompt())).toMatchObject({ omittedRootSessions: 4 });
  expect(facts(prompt()).confirmedRootSessions).toHaveLength(8);
  expect(prompt()).not.toContain('must-not-be-projected');
  confirmed.mockReturnValue([]);
  expect(facts(prompt()).confirmedRootSessions).toEqual([]);
});
it('never exposes a root session entry point even with privileged access present', () => {
  const confirmed = vi.fn(() => []);
  const privileged: PrivilegedTaskAccess = { request: async () => { throw new Error('not requested'); },
    terminal: () => 'terminal', scope: () => ({}), owns: () => false, close() {}, confirmed };
  const prompt = createTaskPrompt(task, [host], () => [], () => [], privileged);
  expect(facts(prompt()).tools).not.toHaveProperty('request_root_session');
});
it('lists published skills as an index whose bodies load through read_skill', () => {
  const skills = [{ id: 'deploy-check', description: 'D'.repeat(200), body: 'full body never enters the prompt' },
    { id: 'incident-discipline', description: '事件纪律', body: 'x' }];
  const prompt = createTaskPrompt(task, [host], () => [], () => [], undefined, () => false, undefined,
    undefined, undefined, undefined, () => skills);
  expect(prompt()).toContain('<available_skills>');
  expect(prompt()).toContain(`- deploy-check: ${'D'.repeat(159)}…`);
  expect(prompt()).toContain('- incident-discipline: 事件纪律');
  expect(prompt()).toContain('read_skill(id)');
  expect(prompt()).not.toContain('full body never enters the prompt');
});
it('omits the skills index when nothing is published', () => {
  const prompt = createTaskPrompt(task, [host], () => [], () => [])();
  expect(prompt).not.toContain('# Available skills');
  expect(prompt).not.toContain('Published skills; call read_skill(id)');
});
