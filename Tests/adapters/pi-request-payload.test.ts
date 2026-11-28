import { expect, it } from 'vitest';
import { captureRequestPayload } from '../../packages/adapters/src/pi-request-payload.js';

const wire = [
  { role: 'system', content: 'You manage hosts.', sections: { safety: 'All changes go through SafetyGate.', removed: null } },
  { role: 'user', content: '检查磁盘使用情况' },
  { role: 'assistant', content: [
    { type: 'thinking', text: '需要先确认目标主机。' },
    { type: 'text', text: '我先查看磁盘。' },
    { type: 'toolCall', id: 'call-1', name: 'run_command', arguments: { command: 'df -h', cwd: '/srv' } }
  ], toolsAdded: [{ name: 'run_command' }] },
  { role: 'toolResult', toolCallId: 'call-1', toolName: 'run_command', isError: false,
    content: [{ type: 'text', text: 'Filesystem  Size  Used\n/dev/sda1  40G   12G' }] },
  { role: 'user', content: [{ type: 'text', text: '顺便看下日志' }, { type: 'image', data: 'raw-bytes' }] }
] as unknown[];

it('serializes the final wire payload with roles, sections, tool calls and redaction-safe structure', () => {
  const capture = captureRequestPayload('conversation', 'remote', wire);
  expect(capture).toMatchObject({ purpose: 'conversation', transport: 'remote', truncated: false });
  expect(capture.totalBytes).toBe(Buffer.byteLength(capture.payload, 'utf8'));
  const text = capture.payload;
  expect(text).toContain('# system');
  expect(text).toContain('You manage hosts.');
  expect(text).toContain('## 小节 safety');
  expect(text).toContain('## 小节 removed：已移除');
  expect(text).toContain('# user');
  expect(text).toContain('检查磁盘使用情况');
  expect(text).toContain('## 思考');
  expect(text).toContain('[工具调用 run_command call-1]');
  expect(text).toContain('"command":"df -h"');
  expect(text).toContain('[新增工具：run_command]');
  expect(text).toContain('# toolResult (run_command)');
  expect(text).toContain('/dev/sda1');
  expect(text).toContain('[图片内容未记录]');
  expect(text).not.toContain('raw-bytes');
});

it('keeps head and tail with a marker when the transcript exceeds the byte budget', () => {
  const large = [{ role: 'user', content: `开头标记\n${'正文'.repeat(60000)}\n结尾标记` }];
  const capture = captureRequestPayload('compaction', undefined, large as unknown[]);
  expect(capture.truncated).toBe(true);
  expect(capture.totalBytes).toBeGreaterThan(64 * 1024);
  expect(capture.payload).toContain('开头标记');
  expect(capture.payload).toContain('结尾标记');
  expect(capture.payload).toContain('[载荷过大，已截断');
  expect(Buffer.byteLength(capture.payload, 'utf8')).toBeLessThan(capture.totalBytes);
  expect(capture).not.toHaveProperty('transport');
});

it('degrades unknown message shapes to bounded markers without throwing', () => {
  const capture = captureRequestPayload('conversation', undefined,
    [null, 42, { role: 'user' }, { role: 'assistant', content: [] }, { content: 'no role' }] as unknown[]);
  expect(capture.truncated).toBe(false);
  expect(capture.payload).toContain('[非对象消息]');
  expect(capture.payload).toContain('# user');
  expect(capture.payload).toContain('# assistant');
  expect(capture.payload).toContain('# unknown');
});
