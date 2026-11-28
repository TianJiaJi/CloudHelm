import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { AppSnapshot, ConversationMessage, ExecutionJobView, OperationView, TaskView, TextProgress } from '@cloudhelm/contracts';
import { presentTurn } from '../../../apps/desktop/src/renderer/conversation-presentation.js';
import { conversationTimeline } from '../../../apps/desktop/src/renderer/conversation-timeline.js';
import { conversationTurns } from '../../../apps/desktop/src/renderer/conversation-turns.js';
import { ConversationTranscript } from '../../../apps/desktop/src/renderer/conversation-transcript.js';

const task: TaskView = { id: 'task', goal: '检查命令顺序', status: 'answered', hostIds: ['host'], localScopes: [],
  modelId: 'fixture', createdAt: 1, updatedAt: 10, requestCount: 2, requestLimit: 100 };
const idle = { model: 'idle' as const, remote: 'idle' as const, stopping: false, canStop: false };
const messages: ConversationMessage[] = [
  { taskId: task.id, role: 'user', entryId: 'input', text: '检查服务器', createdAt: 1 },
  { taskId: task.id, role: 'agent', entryId: 'progress', text: '开始检查', createdAt: 2 },
  { taskId: task.id, role: 'agent', entryId: 'answer', streamId: 'answer-stream', text: '检查结束总结', createdAt: 6 }
];
const operation: OperationView = { id: 'op', taskId: task.id, hostId: 'host', kind: 'command', preview: 'failed-probe',
  status: 'failed', createdAt: 3, completedAt: 4, exitCode: 1 };
const job: ExecutionJobView = { version: 1, jobId: 'job', operationId: operation.id, taskId: task.id, hostId: 'host',
  terminalId: 'A', terminalGeneration: 1, connectionId: 'connection', loginAs: 'user', runAs: 'user',
  status: 'running', createdAt: 3, updatedAt: 4, processSequence: 1, exitObserved: false };
function group(operations = [operation], input = messages) {
  return conversationTurns(conversationTimeline(input, operations), {
    status: task.status, execution: idle, pendingInteraction: false, liveReasoning: false
  })[0]!;
}
function markup(operations = [operation], input = messages) {
  const snapshot = { messages: input, operations, approvals: [], inputs: [], execution: { [task.id]: idle } } as unknown as AppSnapshot;
  return renderToStaticMarkup(createElement(ConversationTranscript, { snapshot, conversation: task, report() {} }));
}

it.each([
  { ...operation },
  { ...operation, status: 'unknown' as const, exitCode: undefined, completedAt: undefined },
  { ...operation, status: 'succeeded' as const, executionJob: job, exitCode: 0 }
])('keeps a $status operation needing attention visible before the answer', (value) => {
  const before = structuredClone(value);
  const html = markup([value]);
  expect(html).toContain(value.preview);
  expect(html.indexOf(value.preview)).toBeLessThan(html.indexOf('检查结束总结'));
  expect(html).toContain('open=""');
  expect(value).toEqual(before);
});

it('retains a failed attempt and successful retry in order before the summary', () => {
  const retry: OperationView = { ...operation, id: 'retry', preview: 'successful-retry', status: 'succeeded', createdAt: 5, completedAt: 5, exitCode: 0 };
  const html = markup([retry, operation]);
  for (const text of ['开始检查', operation.preview, retry.preview, '检查结束总结']) expect(html).toContain(text);
  expect(html.indexOf('开始检查')).toBeLessThan(html.indexOf(operation.preview));
  expect(html.indexOf(operation.preview)).toBeLessThan(html.indexOf(retry.preview));
  expect(html.indexOf(retry.preview)).toBeLessThan(html.indexOf('检查结束总结'));
  expect(operation.status).toBe('failed');
});

it('projects a late snapshot update at the original creation time, not after the summary', () => {
  const turn = group([]);
  expect(presentTurn(turn, new Set()).process.map((entry) => entry.key)).toEqual(['message:progress']);
  const html = markup([{ ...operation, completedAt: 20 }]);
  expect(html).toContain(operation.preview);
  expect(html.indexOf(operation.preview)).toBeLessThan(html.indexOf('检查结束总结'));
});

it('does not let a millisecond timestamp tie move a failed command after its answer', () => {
  const html = markup([{ ...operation, createdAt: 6, completedAt: 6 }]);
  expect(html.indexOf(operation.preview)).toBeLessThan(html.indexOf('检查结束总结'));
});

it('keeps genuine post-answer operations after the answer regardless of success or failure', () => {
  const after: OperationView = { ...operation, id: 'after', status: 'succeeded', preview: 'post-answer-command', createdAt: 7, completedAt: 8, exitCode: 0 };
  const failedAfter = { ...operation, id: 'failed-after', preview: 'post-answer-failure', createdAt: 9, completedAt: 10 };
  const html = markup([after, failedAfter]);
  expect(html).toContain(after.preview);
  expect(html).toContain(failedAfter.preview);
  expect(html.indexOf(operation.preview)).toBe(-1);
  expect(html.indexOf('检查结束总结')).toBeLessThan(html.indexOf(after.preview));
  expect(html.indexOf(after.preview)).toBeLessThan(html.indexOf(failedAfter.preview));
});

it('keeps system notices at their chronological positions and visible', () => {
  const input: ConversationMessage[] = [...messages,
    { taskId: task.id, role: 'system', text: '检查中的系统通知', createdAt: 4 },
    { taskId: task.id, role: 'system', text: '总结后的系统通知', createdAt: 7 }];
  const html = markup([], input);
  expect(html).toContain('检查中的系统通知');
  expect(html).toContain('总结后的系统通知');
  expect(html.indexOf('检查中的系统通知')).toBeLessThan(html.indexOf('检查结束总结'));
  expect(html.indexOf('检查结束总结')).toBeLessThan(html.indexOf('总结后的系统通知'));
});

it('leaves a pending proposal to the backend-authoritative approval dock', () => {
  const proposal: OperationView = { ...operation, status: 'proposed' };
  const view = presentTurn(group([proposal]), new Set([proposal.id]));
  expect(view.process.some((entry) => entry.kind === 'operation')).toBe(false);
  expect(proposal.status).toBe('proposed');
});

it.each([undefined, 'interrupted'] as const)('keeps earlier commands before a live response with status %s', (status) => {
  const live: TextProgress = { id: 'new-stream', text: '新的回答', createdAt: 8, model: { provider: 'fixture', modelId: 'fixture' }, status };
  const view = presentTurn(group(), new Set(), live);
  expect(view.process.map((entry) => entry.key)).toEqual(['message:progress', 'operation:op', 'message:answer']);
  expect(view.text).toBe(live.text);
  expect(view.streaming).toBe(!status);
  expect(view.interrupted).toBe(status === 'interrupted');
});
