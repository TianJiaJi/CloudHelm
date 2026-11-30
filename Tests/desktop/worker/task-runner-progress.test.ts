import { expect, it, vi } from 'vitest';
import { TerminalManager } from '@cloudhelm/application';
import type { TaskView } from '@cloudhelm/contracts';
import { TaskRunner, type TaskSignals } from './task-runner-fixture.js';
import { openAiFixture } from './openai-sse-fixture.js';

it('pauses after ten reworded-plan turns without real observation progress', async () => {
  let count = 0;
  const fixture = await openAiFixture(async () => {
    count++;
    return { calls: [{ id: `new-call-${count}`, name: 'update_plan',
      arguments: { steps: [{ id: `step-${count}`, title: `Reworded plan ${count}`, status: 'pending' }] } }] };
  });
  const events: Parameters<TaskSignals['event']>[0][] = [];
  const task: TaskView = { id: 'progress-task', goal: '重排计划但不做实际观察', hostIds: [], localScopes: [],
    modelId: 'fixture', status: 'draft', requestCount: 0, requestLimit: 30, createdAt: 1, updatedAt: 1 };
  const execute = vi.fn(async () => { throw new Error('Remote execution forbidden in this fixture'); });
  const runner = new TaskRunner(task, [], { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'dummy', baseUrl: fixture.baseUrl }, [],
    new TerminalManager({ data() {}, state() {} }), { execute }, async () => { throw new Error('SSH forbidden'); },
    { event: (event) => events.push(event), requestApproval: async () => false, cancelApproval() {} });
  try {
    await runner.start();
    expect(fixture.errors).toEqual([]);
    expect(count).toBe(10);
    expect(events.filter((event) => event.type === 'task-status').at(-1)).toMatchObject({ status: 'paused' });
    expect(execute).not.toHaveBeenCalled();
  } finally { runner.dispose(); await fixture.close(); }
});
