import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { DebugReplay } from '../../../apps/desktop/src/main/debug-replay.js';

const roots: string[] = [];
function setup(limit?: number) {
  const root = mkdtempSync(join(tmpdir(), 'cloudhelm-debug-replay-'));
  roots.push(root);
  return { root, replay: new DebugReplay(root, limit) };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('captures visible messages only while explicitly enabled, without backfill or raw terminal data', () => {
  const { root, replay } = setup();
  const user = { type: 'task-message', taskId: 'task', role: 'user', createdAt: 1 } as const;
  replay.event({ ...user, text: 'prior-private-data' });
  expect(existsSync(replay.file)).toBe(false);
  expect(replay.control('enable').enabled).toBe(true);
  replay.event({ ...user, text: '检查磁盘\n保留完整正文' });
  replay.event({ ...user, role: 'agent', text: '收到。' });
  replay.event({ type: 'terminal-data', terminalId: 'terminal', data: 'private-pty-data' });
  replay.control('disable');
  replay.event({ ...user, text: 'after-disable' });
  const text = replay.control('read').text!;
  expect(text.trim().split('\n').map((line) => JSON.parse(line).type)).toEqual(['capture-start', 'message', 'message']);
  expect(text).toContain('检查磁盘\\n保留完整正文');
  expect(text).not.toMatch(/private-pty-data|prior-private-data|after-disable/u);
  expect(new DebugReplay(root).control('status').enabled).toBe(false);
  replay.control('clear');
  expect(existsSync(replay.file)).toBe(false);
});

it('redacts known secrets and never expands reference or clarification text', () => {
  const { replay } = setup();
  replay.control('enable');
  const message = { type: 'task-message', taskId: 'task', role: 'user', createdAt: 1 } as const;
  replay.event({ ...message, text: 'expanded-reference', document: { requestId: 'r', parts: [
    { type: 'text', text: 'token=secret-value-123 ' },
    { type: 'reference', reference: { id: 'ref', kind: 'terminal', capturedAt: 1 }, content: 'reference-secret' }
  ] } });
  replay.event({ ...message, source: 'clarification', text: 'clarification-answer' });
  const text = replay.control('read').text!;
  expect(text).toContain('引用正文未记录');
  expect(text).not.toMatch(/expanded-reference|reference-secret|secret-value-123|clarification-answer/u);
});

it('stops at the local capacity limit without truncating existing records', () => {
  const { replay } = setup(512);
  replay.control('enable');
  const before = replay.control('read').text;
  replay.event({ type: 'task-message', taskId: 'task', role: 'user', createdAt: 1, text: '内容'.repeat(1024) });
  expect(replay.control('read')).toMatchObject({ enabled: false, error: expect.stringContaining('容量上限'), text: before });
});

it('keeps separate operation IDs for one tool call and records terminal provenance with redacted output tail', () => {
  const { replay } = setup();
  replay.control('enable');
  const op = { taskId: 'task', hostId: 'host', toolCallId: 'call', kind: 'command', createdAt: 1 } as const;
  replay.operation({ ...op, id: 'observation', status: 'succeeded', preview: 'id', exitCode: 0, logRef: 'terminal-1',
    commandSource: { version: 1, cwd: '/srv/app' }, outputTail: 'disk ok\nsecret-key=leaked-value' });
  replay.operation({ ...op, id: 'candidate', status: 'denied', preview: 'blocked command', ruleId: 'continuation-read-only' });
  const lines = replay.control('read').text!.trim().split('\n').map((line) => JSON.parse(line));
  expect(lines.slice(1)).toMatchObject([{ toolCallId: 'call', operationId: 'observation', exitCode: 0,
    terminalId: 'terminal-1', cwd: '/srv/app' },
    { toolCallId: 'call', operationId: 'candidate', ruleId: 'continuation-read-only' }]);
  const text = JSON.stringify(lines);
  expect(text).toContain('disk ok');
  expect(text).not.toContain('leaked-value');
});

it('records the final model payload and terminal commands while enabled', () => {
  const { replay } = setup();
  replay.modelPayload({ taskId: 'task', purpose: 'conversation', transport: 'remote', payload: 'unlogged-payload',
    truncated: false, totalBytes: 15 });
  replay.terminalCommand({ type: 'terminal-command', terminalId: 'terminal-1', generation: 2, phase: 'start',
    command: 'df -h', taskId: 'task', hostId: 'host' });
  expect(replay.control('read').text).toBe('');
  replay.control('enable');
  replay.modelPayload({ taskId: 'task', purpose: 'conversation', transport: 'remote',
    payload: '# system\nUse tools.\n\n# user\ntoken=secret-value-123', truncated: false, totalBytes: 47 });
  replay.modelPayload({ taskId: 'task', purpose: 'compaction', payload: 'summary'.repeat(4096), truncated: true, totalBytes: 28672 });
  replay.terminalCommand({ type: 'terminal-command', terminalId: 'terminal-1', generation: 2, phase: 'start',
    command: 'df -h', taskId: 'task', hostId: 'host' });
  replay.terminalCommand({ type: 'terminal-command', terminalId: 'terminal-1', generation: 2, phase: 'end', exitCode: 0 });
  replay.diagnostic({ event: 'terminal.state', terminalId: 'terminal-1', status: 'open' });
  replay.diagnostic({ event: 'terminal.data', text: 'unrelated' });
  const lines = replay.control('read').text!.trim().split('\n').map((line) => JSON.parse(line));
  expect(lines.map((line) => line.type)).toEqual(['capture-start', 'model-payload', 'model-payload',
    'terminal-command-record', 'terminal-command-record', 'diagnostic']);
  expect(lines[1]).toMatchObject({ taskId: 'task', purpose: 'conversation', transport: 'remote', truncated: false, totalBytes: 47 });
  expect(lines[2]).toMatchObject({ purpose: 'compaction', truncated: true });
  expect(lines[3]).toMatchObject({ terminalId: 'terminal-1', generation: 2, phase: 'start', command: 'df -h', taskId: 'task', hostId: 'host' });
  expect(lines[4]).toMatchObject({ terminalId: 'terminal-1', phase: 'end', exitCode: 0 });
  expect(lines[4]).not.toHaveProperty('taskId');
  expect(lines[5]).toMatchObject({ event: 'terminal.state', terminalId: 'terminal-1', status: 'open' });
  const text = JSON.stringify(lines);
  expect(text).toContain('Use tools.');
  expect(text).not.toMatch(/unlogged-payload|unrelated|secret-value-123/u);
});
