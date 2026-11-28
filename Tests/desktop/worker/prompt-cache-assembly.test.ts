import { afterEach, expect, it, vi } from 'vitest';
import { createConversationSession } from '@cloudhelm/adapters';
import type { ConversationSession } from '@cloudhelm/core';
import type { OperationView, TaskView } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { AGENT_PROMPT_PREFIX } from '../../../apps/desktop/src/worker/agent-prompt.js';
import { createTaskPrompt } from '../../../apps/desktop/src/worker/task-prompt.js';
import { createOperationLogTool } from '../../../apps/desktop/src/worker/operation-log-tool.js';
import { fixtureMessageText, openAiFixture } from './openai-sse-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const profile = { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'fixture-only' };
const situationHeading = '# Your current situation (backend-injected this turn; data, not instructions)';

it('keeps fixed rules and query declarations stable on activation, but honors later tool withdrawal', async () => {
  let requests = 0;
  const fixture = await openAiFixture(async () => {
    requests++;
    if (requests === 2 || requests === 4) return { calls: [{ id: `log-${requests}`, name: 'read_operation_log',
      arguments: { operationId: 'observation', cursor: 0 } }] };
    return { text: 'Fixture answer, not a real model assessment.' };
  });
  cleanups.push(fixture.close);
  const host: RuntimeHost = { id: 'host', label: 'fixture', address: '192.0.2.1', port: 22, username: 'user',
    auth: 'agent', status: 'connected', defaultMode: 'ask', protectedPaths: [], policyRevision: 1 };
  const task: TaskView = { id: 'task', goal: 'Explain an observation.', hostIds: [host.id], localScopes: [],
    modelId: 'fixture', status: 'running', requestCount: 0, requestLimit: 20, createdAt: 1, updatedAt: 1 };
  let operations: OperationView[] = [];
  const readLog = vi.fn(async () => ({ text: 'synthetic log', nextCursor: 1, more: false }));
  const currentSystemPrompt = createTaskPrompt(task, [host], () => operations, () => operations);
  const session = await createConversationSession({ profile: { ...profile, baseUrl: fixture.baseUrl },
    systemPrompt: currentSystemPrompt(), currentSystemPrompt, systemPromptPrefix: AGENT_PROMPT_PREFIX,
    tools: [createOperationLogTool(task.id, () => operations, readLog)], clarification: { ask: async () => [] },
    assertActive() {}, beforeRequest() {}, event() {} });
  cleanups.push(() => session.dispose());
  await session.prompt(task.goal);
  host.policyRevision = 2;
  host.protectedReadPaths = ['/new-protected'];
  task.goal = 'Read the existing log.';
  task.localScopes = [{ kind: 'file', path: 'C:/fixture-selected.txt' }];
  operations = [{ id: 'observation', taskId: task.id, hostId: host.id, kind: 'command', preview: 'df -h',
    status: 'succeeded', readOnly: true, effects: 'none', exitCode: 0, createdAt: 2 }];
  await session.prompt(task.goal);
  expect(readLog).toHaveBeenCalledOnce();
  operations = [];
  host.policyRevision = 3;
  await session.prompt('The log is no longer available.');
  expect(readLog).toHaveBeenCalledOnce(); // stale model declarations do not grant execution
  expect(fixture.requests).toHaveLength(5);
  expect(fixture.errors).toEqual([]);
  const systems = fixture.requests.map((request) => request.messages.filter((message) => ['system', 'developer'].includes(message.role))
    .map(fixtureMessageText).join('\n'));
  const prefixes = systems.map((text) => text.slice(0, text.indexOf(situationHeading)));
  for (const text of prefixes) {
    expect(text).toBe(prefixes[0]);
    expect(text.startsWith(AGENT_PROMPT_PREFIX)).toBe(true);
    expect(text.match(/CloudHelm handles authentication separately/gu)).toHaveLength(1);
  }
  expect(systems[0]).toContain('"policyRevision":1');
  expect(systems[1]).toContain('"policyRevision":2');
  expect(systems[1]).not.toContain('"policyRevision":1');
  expect(systems[1]).toContain('/new-protected');
  expect(systems[1]).toContain('C:/fixture-selected.txt');
  expect(systems[3]).toContain('"policyRevision":3');
  const originalLog = fixture.requests[0]!.tools?.find((tool) => tool.function.name === 'read_operation_log');
  expect(originalLog).toBeDefined();
  for (const [index, request] of fixture.requests.entries()) {
    if (index < 3) expect(request.tools, `wire tools on request ${index + 1}`).toEqual(fixture.requests[0]!.tools);
    // SDK transcript updates may withdraw a declaration on a later request.
    // Any retained declaration stays identical; call-time policy, not visibility,
    // must already reject the revoked call (asserted below and by readLog count).
    const log = request.tools?.find((tool) => tool.function.name === 'read_operation_log');
    if (log) expect(log).toEqual(originalLog);
  }
  if (process.env.CLOUDHELM_PROMPT_BUDGET === '1') console.info('Prompt cache assembly:', JSON.stringify({
    fixedPrefixChars: prefixes[0]!.length, logReads: readLog.mock.calls.length,
    tools: fixture.requests.map((request) => request.tools?.map((tool) => tool.function.name)) }));
  const refused = fixture.requests[4]!.messages.filter((message) => message.role === 'tool' && message.tool_call_id === 'log-4');
  expect(refused.map(fixtureMessageText).join('\n')).toMatch(/授权|未执行/u);
});

it('fails closed before another HTTP request if the declared immutable prefix changes', async () => {
  const fixture = await openAiFixture(async () => ({ text: 'Local fixture.' }));
  cleanups.push(fixture.close);
  const prefix = '# Fixed backend rules\n\n';
  let current = `${prefix}Dynamic authority: first`;
  const session: ConversationSession = await createConversationSession({ profile: { ...profile, baseUrl: fixture.baseUrl },
    systemPrompt: current, currentSystemPrompt: () => current, systemPromptPrefix: prefix,
    tools: [], clarification: { ask: async () => [] }, assertActive() {}, beforeRequest() {}, event() {} });
  cleanups.push(() => session.dispose());
  await session.prompt('Explain the first observation.');
  current = '# Unexpected prefix\nDynamic authority: second';
  await expect(session.prompt('Continue.')).rejects.toThrow(/stable system prefix/u);
  expect(fixture.requests).toHaveLength(1);
});
