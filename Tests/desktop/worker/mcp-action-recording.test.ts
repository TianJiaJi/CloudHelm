import { expect, it } from 'vitest';
import { ActionRecorder } from '@cloudhelm/application';
import type { SessionEvent, ToolActionEvent } from '@cloudhelm/core';
import { createMcpActionRecorder, withMcpActionRecording } from '../../../apps/desktop/src/worker/mcp-action-recording.js';

const recorder = (lines?: string[]): ActionRecorder => new ActionRecorder(lines ? {
  append: (line) => { lines.push(line); }
} : undefined);
const start = (id: string, name: string, args: unknown): SessionEvent =>
  ({ type: 'tool-start', id, name, args });
const end = (id: string, name: string, isError = false, durationMs = 7): SessionEvent =>
  ({ type: 'tool-end', id, name, isError, durationMs });

it('records exactly one ledger entry per completed direct MCP call with redacted params', () => {
  const sink = recorder();
  const record = createMcpActionRecorder(sink, 'task-1');
  record(start('c1', 'mcp__docs__search', { query: 'deploy', api_key: 'sk-live' }));
  record(end('c1', 'mcp__docs__search', false, 12));
  record(end('c1', 'mcp__docs__search', false, 12)); // duplicate end never double-records
  const events = sink.query() as ToolActionEvent[];
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ seq: 1, taskId: 'task-1', actor: 'ai', action: 'mcp__docs__search',
    params: { query: 'deploy', api_key: '[redacted]' }, outcome: { status: 'ok' }, durationMs: 12 });
  expect(JSON.stringify(events[0])).not.toContain('sk-live');
});

it('marks failed MCP calls as errors and keeps the params pairing per call id', () => {
  const sink = recorder();
  const record = createMcpActionRecorder(sink, 'task-1');
  record(start('ok', 'mcp__docs__search', { query: 'a' }));
  record(start('bad', 'mcp__docs__mutate', { target: 'b' }));
  record(end('bad', 'mcp__docs__mutate', true, 3));
  record(end('ok', 'mcp__docs__search', false, 40));
  const events = sink.query() as ToolActionEvent[];
  expect(events.map((event) => [event.action, event.outcome.status, event.params])).toEqual([
    ['mcp__docs__mutate', 'error', { target: 'b' }],
    ['mcp__docs__search', 'ok', { query: 'a' }]
  ]);
  expect(events.map((event) => event.seq)).toEqual([1, 2]);
});

it('never records unpaired events: a ghost end or a start without a completion stays off the ledger', () => {
  const sink = recorder();
  const record = createMcpActionRecorder(sink, 'task-1');
  record(end('ghost', 'mcp__docs__search', false, 5)); // end without a start
  record(start('hung', 'mcp__docs__search', { query: 'x' })); // start without an end
  expect(sink.query()).toHaveLength(0);
});

it('ignores non-MCP tool events and keeps the composed session event stream intact', () => {
  const sink = recorder();
  const seen: SessionEvent[] = [];
  const wrapped = withMcpActionRecording(sink, 'task-2', (event) => seen.push(event));
  wrapped(start('b1', 'shell', { command: 'uptime' }));
  wrapped(end('b1', 'shell', false, 2));
  wrapped({ type: 'turn-end' });
  expect(sink.query()).toHaveLength(0); // business tools record through withActionRecording, not here
  expect(seen.map((event) => event.type)).toEqual(['tool-start', 'tool-end', 'turn-end']);
  wrapped(start('m1', 'mcp__docs__search', { query: 'q' }));
  wrapped(end('m1', 'mcp__docs__search', true, 9));
  expect(sink.query()).toHaveLength(1);
  expect(seen).toHaveLength(5); // mcp events pass through to the next listener untouched
  expect(sink.query()[0]).toMatchObject({ taskId: 'task-2', action: 'mcp__docs__search',
    params: { query: 'q' }, outcome: { status: 'error' }, durationMs: 9 });
});
