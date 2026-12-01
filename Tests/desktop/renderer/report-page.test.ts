import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { AppSnapshot, TaskView } from '@cloudhelm/contracts';
import { ReportPage } from '../../../apps/desktop/src/renderer/workspace-pages.js';

function conversation(id: string): TaskView {
  return { id, goal: '检查目标', status: 'answered', hostIds: ['host'], localScopes: [], modelId: 'fixture',
    requestCount: 1, requestLimit: 10, createdAt: 1, updatedAt: 2 };
}
const messages: AppSnapshot['messages'] = [{ taskId: 'task', role: 'agent', text: '只应出现在聊天里的正文', createdAt: 3 }];
it('does not repeat the transcript the main chat already shows for the current conversation', () => {
  const task = conversation('task');
  const markup = renderToStaticMarkup(createElement(ReportPage,
    { conversation: task, operations: [], report() {}, messages, selectedConversationId: 'task' }));
  expect(markup).not.toContain('只应出现在聊天里的正文');
  expect(markup).not.toContain('对话记录');
  expect(markup).toContain('对话内容见主聊天');
});
it('keeps the transcript when reviewing another conversation as a full report', () => {
  const task = conversation('history');
  const markup = renderToStaticMarkup(createElement(ReportPage,
    { conversation: task, operations: [], report() {}, messages: [{ ...messages[0]!, taskId: 'history' }], selectedConversationId: 'other' }));
  expect(markup).toContain('只应出现在聊天里的正文');
  expect(markup).toContain('对话记录');
});
