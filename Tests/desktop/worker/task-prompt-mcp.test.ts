import { expect, it } from 'vitest';
import type { TaskView } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import type { SubagentMcpServer } from '@cloudhelm/core';
import { createTaskPrompt, mcpServersBlock } from '../../../apps/desktop/src/worker/task-prompt.js';

const host: RuntimeHost = { id: 'host', label: 'host', address: '192.0.2.1', port: 22, username: 'user', auth: 'agent',
  status: 'connected', defaultMode: 'permissive', protectedPaths: [], policyRevision: 1 };
const task: TaskView = { id: 'task', goal: '查资料', hostIds: ['host'], localScopes: [], modelId: 'fixture',
  status: 'running', requestCount: 0, requestLimit: 100, createdAt: 1, updatedAt: 1 };
const stdio: SubagentMcpServer = { id: '01234567-89ab-cdef-0123-456789abcdef', label: 'Runner',
  kind: 'stdio', command: 'npx', args: ['-y', 'docs-mcp'], env: { TOKEN: 'secret-value' }, cwd: 'C:\\tmp' };
const http: SubagentMcpServer = { id: 'fedcba98-7654-3210-fedc-ba9876543210', label: '资料库',
  kind: 'http', url: 'https://docs.example.com/mcp', headers: { Authorization: 'Bearer secret-token' } };

it('names the mcp__ convention for direct sessions and lists connectors inside the data fence', () => {
  const block = mcpServersBlock({ direct: true, servers: [stdio, http] });
  expect(block).toContain('attached to this session');
  expect(block).toContain('mcp__<connector id>__<tool>');
  expect(block).toContain('<mcp_servers>');
  expect(block).toContain(`- ${stdio.id}: Runner`);
  expect(block).toContain(`- ${http.id}: 资料库`);
});

it('routes indirect sessions through delegate_spawn briefings instead of claiming tools', () => {
  const block = mcpServersBlock({ direct: false, servers: [http] });
  expect(block).toContain('This session holds no direct MCP tools');
  expect(block).toContain('delegate_spawn a subagent and name the connector id in the briefing');
  expect(block).toContain(`- ${http.id}: 资料库`);
  expect(block).not.toContain('mcp__<connector id>__<tool>');
});

it('omits the whole MCP section when no connector is enabled', () => {
  expect(mcpServersBlock({ direct: true, servers: [] })).toBe('');
  expect(mcpServersBlock({ direct: false, servers: [] })).toBe('');
  const prompt = createTaskPrompt(task, [host], () => [], () => [], undefined, () => false, undefined, undefined,
    undefined, undefined, undefined, () => ({ direct: true, servers: [] }))();
  expect(prompt).not.toContain('# MCP connectors');
});

it('keeps stdio command/env values and http headers out of the prompt entirely', () => {
  for (const direct of [true, false]) {
    const block = mcpServersBlock({ direct, servers: [stdio, http] });
    expect(block).not.toContain('docs-mcp');
    expect(block).not.toContain('TOKEN');
    expect(block).not.toContain('secret-value');
    expect(block).not.toContain('Authorization');
    expect(block).not.toContain('secret-token');
    expect(block).not.toContain('https://docs.example.com');
    expect(block).not.toContain('C:\\tmp');
  }
});

it('threads the MCP context into the assembled task prompt and stays silent without the argument', () => {
  const prompt = createTaskPrompt(task, [host], () => [], () => [], undefined, () => false, undefined, undefined,
    undefined, undefined, undefined, () => ({ direct: false, servers: [http] }))();
  expect(prompt).toContain('# MCP connectors');
  expect(prompt).toContain(`- ${http.id}: 资料库`);
  expect(prompt).toContain('delegate_spawn');
  const withoutArgument = createTaskPrompt(task, [host], () => [], () => [])();
  expect(withoutArgument).not.toContain('# MCP connectors'); // 默认第 12 参关闭：既有调用方不带 MCP 段
});
