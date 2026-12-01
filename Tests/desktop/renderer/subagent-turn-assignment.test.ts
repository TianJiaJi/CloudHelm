import { expect, it } from 'vitest';
import type { ConversationMessage, OperationView, SubagentAgentRecord } from '@cloudhelm/contracts';
import type { ConversationTurn } from '../../../apps/desktop/src/renderer/conversation-turns.js';
import { assignSubagentRecordsToTurns } from '../../../apps/desktop/src/renderer/subagent-turn-assignment.js';

const anchor = (entryId: string, createdAt: number): { kind: 'message'; key: string; value: ConversationMessage } =>
  ({ kind: 'message', key: `message:${entryId}`, value: { taskId: 'task', role: 'user', entryId, text: entryId, createdAt } });
const operationEntry = (id: string, createdAt: number): { kind: 'operation'; key: string; value: OperationView } =>
  ({ kind: 'operation', key: `operation:${id}`, value: { id, taskId: 'task', hostId: 'prod', kind: 'command',
    preview: `echo ${id}`, status: 'succeeded', createdAt, completedAt: createdAt + 1, exitCode: 0 } });
const turn = (key: string, input?: ReturnType<typeof anchor>, entries: ConversationTurn['entries'] = []): ConversationTurn => ({
  key, input, entries, supplements: [], foldable: false, operationCount: 0, messageCount: 0, riskCount: 0, latest: false
});
const record = (agentId: string, createdAt: number): SubagentAgentRecord =>
  ({ agentId, taskId: 'task', briefing: agentId, targetHostId: 'prod', kind: 'research', status: 'done', createdAt });

it('anchors a settled card to the turn in which the agent started, even after that turn finished', () => {
  const turns = [turn('message:first', anchor('first', 100)), turn('message:second', anchor('second', 400))];
  const { byTurn, unmatched } = assignSubagentRecordsToTurns(turns, [record('early', 250), record('next', 500)]);
  expect(byTurn.get('message:first')?.map((item) => item.agentId)).toEqual(['early']);
  expect(byTurn.get('message:second')?.map((item) => item.agentId)).toEqual(['next']);
  expect(unmatched).toEqual([]);
});

it('assigns a record created exactly at a turn start to that new turn', () => {
  const turns = [turn('message:first', anchor('first', 100)), turn('message:second', anchor('second', 400))];
  const { byTurn } = assignSubagentRecordsToTurns(turns, [record('boundary', 400)]);
  expect(byTurn.get('message:first')).toBeUndefined();
  expect(byTurn.get('message:second')?.map((item) => item.agentId)).toEqual(['boundary']);
});

it('keeps records older than every turn anchor at the tail', () => {
  const turns = [turn('message:first', anchor('first', 100))];
  const { byTurn, unmatched } = assignSubagentRecordsToTurns(turns, [record('orphan', 50)]);
  expect(byTurn.size).toBe(0);
  expect(unmatched.map((item) => item.agentId)).toEqual(['orphan']);
});

it('skips anchorless turns instead of anchoring records to them', () => {
  const synthetic = turn('earlier-context');
  const turns = [synthetic, turn('message:first', anchor('first', 100))];
  const { byTurn, unmatched } = assignSubagentRecordsToTurns(turns, [record('before', 80), record('within', 120)]);
  expect(byTurn.get('earlier-context')).toBeUndefined();
  expect(unmatched.map((item) => item.agentId)).toEqual(['before']);
  expect(byTurn.get('message:first')?.map((item) => item.agentId)).toEqual(['within']);
});

it('falls back to the first entry timestamp when a turn has no user input', () => {
  const turns = [turn('earlier-context', undefined, [operationEntry('op', 30)])];
  const { byTurn, unmatched } = assignSubagentRecordsToTurns(turns, [record('after-op', 60), record('before-op', 10)]);
  expect(byTurn.get('earlier-context')?.map((item) => item.agentId)).toEqual(['after-op']);
  expect(unmatched.map((item) => item.agentId)).toEqual(['before-op']);
});

it('groups multiple records per turn, oldest first, regardless of input order', () => {
  const turns = [turn('message:first', anchor('first', 100)), turn('message:second', anchor('second', 400))];
  const { byTurn } = assignSubagentRecordsToTurns(turns,
    [record('late-second', 600), record('early-first', 150), record('mid-second', 450), record('mid-first', 300)]);
  expect(byTurn.get('message:first')?.map((item) => item.agentId)).toEqual(['early-first', 'mid-first']);
  expect(byTurn.get('message:second')?.map((item) => item.agentId)).toEqual(['mid-second', 'late-second']);
});
