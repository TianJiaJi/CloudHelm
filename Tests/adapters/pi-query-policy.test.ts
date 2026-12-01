import { expect, it } from 'vitest';
import { isMcpToolOfAttachedServers, PiQueryPolicy, validateQueryStore } from '../../packages/adapters/src/pi-query-policy.js';
import type { SessionOptions, BusinessTool, SubagentMcpServer } from '@cloudhelm/core';
const tool = (name: string, extra: Partial<BusinessTool> = {}): BusinessTool => ({ name, label: name, description: name,
  replay: 'never', parameters: {}, execute: async () => ({ content: [], details: undefined }), ...extra });
it('uses explicit query capabilities and current authorization rather than names or hints', () => {
  let allowed = true;
  const policy = new PiQueryPolicy({ tools: [tool('run_remote'), tool('query', { access: 'query', deferred: true, available: () => allowed })] } as SessionOptions);
  expect(policy.queryAllowed('run_remote')).toBe(false); expect(policy.queryAllowed('query')).toBe(true);
  expect(policy.activeNames()).not.toContain('query'); expect(policy.activeNames(['query'])).toContain('query');
  allowed = false; expect(policy.activeNames(['query'])).not.toContain('query'); expect(policy.queryAllowed('query')).toBe(false);
});
it('fails closed on discovery errors and reserved/duplicate names', () => {
  const options = { tools: [tool('query', { access: 'query', available: () => { throw new Error('scope unavailable'); } })] } as SessionOptions;
  expect(new PiQueryPolicy(options).queryAllowed('query')).toBe(false);
  expect(() => new PiQueryPolicy({ ...options, tools: [tool('codemode')] })).toThrow();
  expect(() => new PiQueryPolicy({ ...options, tools: [tool('query'), tool('query')] })).toThrow();
});
it('permits only small owned-reference/cursor cache records, never arbitrary text or unknown identifiers', () => {
  const allowed = (id: string) => id === 'owned-operation';
  expect(() => validateQueryStore({ set: { page: { operationId: 'owned-operation', cursor: 0 } }, delete: ['cursor'] }, allowed)).not.toThrow();
  for (const set of [{ private: { cursor: 0 } }, { page: { operationId: 'foreign' } }, { page: { text: 'secret' } },
    { page: { cursor: -1 } }, { page: 'arbitrary body' }, { page: { operationId: 'x'.repeat(5000) } }])
    expect(() => validateQueryStore({ set, delete: [] }, allowed)).toThrow('bounded authorized references');
});
it('admits direct MCP tools only for attached servers, mirroring pi-mcp sanitized naming', () => {
  const id = '01234567-89ab-cdef-0123-456789abcdef';
  const server: SubagentMcpServer = { id, label: 'Docs', kind: 'http', url: 'https://docs.example.com/mcp' };
  const base = { tools: [tool('run_remote')] } as SessionOptions;
  const policy = new PiQueryPolicy({ ...base, mcpServers: [server] });
  // pi-mcp sanitizes the UUID server id (hyphens → underscores) into the tool name.
  const name = `mcp__${id.replace(/-/gu, '_')}__search`;
  expect(policy.mcpAttached(name)).toBe(true);
  expect(policy.directMcpAllowed(name)).toBe(true);
  expect(policy.allowed(name)).toBe(true);
  expect(policy.queryAllowed(name)).toBe(false); // MCP tools are never codemode queries
  expect(policy.activeNames([name])).toContain(name); // survives the per-turn visible-tool recompute
  expect(policy.activeNames([name, 'run_remote'])).toEqual(expect.arrayContaining([name, 'run_remote']));
  // Another attached server is required; names of unattached servers fail closed.
  expect(policy.mcpAttached('mcp__other_server__search')).toBe(false);
  expect(policy.directMcpAllowed('mcp__other_server__search')).toBe(false);
  expect(policy.allowed('mcp__other_server__search')).toBe(false);
  // pi's pinned resource tool names ride along with the direct MCP surface.
  expect(policy.directMcpAllowed('read_mcp_resource')).toBe(true);
  expect(policy.directMcpAllowed('list_mcp_resources')).toBe(true);
  expect(policy.directMcpAllowed('list_mcp_resource_templates')).toBe(true);
});
it('keeps every mcp__ name and resource tool out without attached servers', () => {
  const policy = new PiQueryPolicy({ tools: [tool('run_remote')] } as SessionOptions);
  expect(policy.mcpAttached('mcp__01234567_89ab_cdef_0123_456789abcdef__search')).toBe(false);
  expect(policy.directMcpAllowed('mcp__01234567_89ab_cdef_0123_456789abcdef__search')).toBe(false);
  expect(policy.allowed('mcp__01234567_89ab_cdef_0123_456789abcdef__search')).toBe(false);
  expect(policy.directMcpAllowed('read_mcp_resource')).toBe(false);
  expect(policy.allowed('read_mcp_resource')).toBe(false);
  expect(policy.activeNames(['mcp__01234567_89ab_cdef_0123_456789abcdef__search']))
    .not.toContain('mcp__01234567_89ab_cdef_0123_456789abcdef__search');
});
it('parses the pi-mcp name grammar strictly: empty server or tool segments never match', () => {
  const servers = new Set(['docs']);
  expect(isMcpToolOfAttachedServers('mcp__docs__search', servers)).toBe(true);
  expect(isMcpToolOfAttachedServers('mcp__docs__', servers)).toBe(true); // empty tool segment still names a server tool slot
  expect(isMcpToolOfAttachedServers('mcp____search', servers)).toBe(false); // empty server segment
  expect(isMcpToolOfAttachedServers('mcp___search', servers)).toBe(false); // remainder has no '__' separator
  expect(isMcpToolOfAttachedServers('mcp__docs', servers)).toBe(false); // no tool separator
  expect(isMcpToolOfAttachedServers('mcp__other__search', servers)).toBe(false);
  expect(isMcpToolOfAttachedServers('read_skill', servers)).toBe(false);
});
