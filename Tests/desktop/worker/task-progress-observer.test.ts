import { expect, it } from 'vitest';
import type { BusinessTool } from '@cloudhelm/core';
import type { OperationView } from '@cloudhelm/contracts';
import { TaskProgress } from '../../../apps/desktop/src/worker/task-progress.js';
import { observeProgressTools } from '../../../apps/desktop/src/worker/task-progress-observer.js';

it('ignores plan wording and failed reads, regardless of new tool-call IDs', async () => {
  const progress = new TaskProgress();
  const tool: BusinessTool = { name: 'update_plan', label: '', description: '', parameters: {}, replay: 'never',
    execute: async (id) => ({ content: [{ type: 'text', text: id }], details: undefined }) };
  const observed = observeProgressTools([tool], progress, () => [])[0]!;
  for (let index = 0; index < 10; index++) { await observed.execute(`call-${index}`, {} as never); progress.endTurn(); }
  expect(progress.stalled).toBe(true);
  const failed = observeProgressTools([{ ...tool, name: 'read_operation_log',
    execute: async () => ({ content: [{ type: 'text', text: 'different failure' }], details: { kind: 'operation-log', operationId: 'op', availability: 'available', cursor: 0, nextCursor: 1, sha256: 'log-sha' }, isError: true }) }], progress, () => [])[0]!;
  await failed.execute('another', {} as never); progress.endTurn();
  expect(progress.idleTurns).toBe(11);
});
it('deduplicates equal log observations even when operation IDs change', async () => {
  const progress = new TaskProgress(); let id = 'first';
  const operation = (): OperationView => ({ id, taskId: 'task', hostId: 'host', kind: 'command', preview: 'df -h',
    intentKey: 'same-command-identity', status: 'succeeded', readOnly: true, createdAt: 1 });
  const tool: BusinessTool = { name: 'read_operation_log', label: '', description: '', parameters: {}, replay: 'never',
    execute: async () => ({ content: [], details: { kind: 'operation-log', operationId: id, availability: 'available', cursor: 0, nextCursor: 1, sha256: 'same-observation' } }) };
  const observed = observeProgressTools([tool], progress, () => [operation()])[0]!;
  await observed.execute('call1', {} as never); progress.endTurn();
  id = 'different-proposal'; await observed.execute('call2', {} as never); progress.endTurn();
  expect(progress.idleTurns).toBe(1);
});
it('counts new log content by its hash, not repeated reads or tool-call IDs', async () => {
  const progress = new TaskProgress(); let sha = 'log-hash-one';
  const operation = (): OperationView => ({ id: 'op', taskId: 'task', hostId: 'host', kind: 'command', preview: 'df -h',
    intentKey: 'same-command-identity', status: 'succeeded', readOnly: true, createdAt: 1 });
  const tool: BusinessTool = { name: 'read_operation_log', label: '', description: '', parameters: {}, replay: 'never',
    execute: async () => ({ content: [], details: { kind: 'operation-log', operationId: 'op', availability: 'available', cursor: 0, nextCursor: 1, sha256: sha } }) };
  const observed = observeProgressTools([tool], progress, () => [operation()])[0]!;
  await observed.execute('call-one', {} as never); progress.endTurn();
  await observed.execute('call-two', {} as never); progress.endTurn();
  expect(progress.idleTurns).toBe(1);
  sha = 'log-hash-two'; await observed.execute('call-three', {} as never); progress.endTurn();
  expect(progress.idleTurns).toBe(0);
});
