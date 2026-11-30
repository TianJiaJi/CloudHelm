import { describe, expect, it } from 'vitest';
import { SUBAGENT_MCP_SERVERS_MAX, SUBAGENT_SKILLS_MAX, SubagentResourcesError, validateSubagentResources } from '../../packages/core/src/subagent-resources.js';

const UUID = '01234567-89ab-cdef-0123-456789abcdef';

function server(overrides: Record<string, unknown> = {}) {
  return { id: UUID, label: 'Docs', endpoint: 'https://docs.example.com/mcp', ...overrides };
}

function skill(overrides: Record<string, unknown> = {}) {
  return { id: 'deploy-checks', description: '部署前检查清单', body: '逐项核对回滚与备份。', ...overrides };
}

function snapshot(overrides: Record<string, unknown> = {}) {
  return { mcpServers: [server()], skills: [skill()], ...overrides };
}

describe('subagent resource snapshot validation', () => {
  it('accepts a well-formed snapshot and keeps the closed-world field sets', () => {
    const validated = validateSubagentResources(snapshot());
    expect(validated).toEqual({ mcpServers: [server()], skills: [skill()] });
  });

  it('rejects non-objects, arrays and unknown top-level fields', () => {
    for (const bad of [undefined, null, 'x', 7, [], { mcpServers: [], skills: [], extra: 1 }]) {
      expect(() => validateSubagentResources(bad)).toThrow(SubagentResourcesError);
    }
  });

  it('enforces the connector and skill library caps', () => {
    const batchId = (index: number): string => `01234567-89ab-cdef-0123-456789abcd${String(index).padStart(2, '0')}`;
    expect(() => validateSubagentResources({ mcpServers: Array.from({ length: SUBAGENT_MCP_SERVERS_MAX },
      (_, index) => server({ id: batchId(index) })), skills: [] })).not.toThrow();
    expect(() => validateSubagentResources({ mcpServers: Array.from({ length: SUBAGENT_MCP_SERVERS_MAX + 1 },
      (_, index) => server({ id: batchId(index) })), skills: [] })).toThrow(SubagentResourcesError);
    expect(() => validateSubagentResources({ mcpServers: [], skills: Array.from({ length: SUBAGENT_SKILLS_MAX },
      (_, index) => skill({ id: `skill-${index}` })) })).not.toThrow();
    expect(() => validateSubagentResources({ mcpServers: [], skills: Array.from({ length: SUBAGENT_SKILLS_MAX + 1 },
      (_, index) => skill({ id: `skill-${index}` })) })).toThrow(SubagentResourcesError);
    expect(() => validateSubagentResources({ mcpServers: 'nope', skills: [] })).toThrow(SubagentResourcesError);
    expect(() => validateSubagentResources({ mcpServers: [], skills: {} })).toThrow(SubagentResourcesError);
  });

  it('validates MCP server identity, label and public HTTPS endpoint', () => {
    expect(() => validateSubagentResources({ mcpServers: [server({ extra: true })], skills: [] })).toThrow('含未知字段');
    for (const id of ['', 'not-a-uuid', `${UUID}x`]) {
      expect(() => validateSubagentResources({ mcpServers: [server({ id })], skills: [] })).toThrow(SubagentResourcesError);
    }
    for (const label of ['', 'x'.repeat(65), 'bad\u0001label']) {
      expect(() => validateSubagentResources({ mcpServers: [server({ label })], skills: [] })).toThrow(SubagentResourcesError);
    }
    for (const endpoint of ['', 'http://docs.example.com/mcp', 'https://user:pass@docs.example.com/mcp',
      'https://docs.example.com/m cp', `https://docs.example.com/${'x'.repeat(2100)}`, 'ftp://docs.example.com/mcp']) {
      expect(() => validateSubagentResources({ mcpServers: [server({ endpoint })], skills: [] })).toThrow(SubagentResourcesError);
    }
  });

  it('rejects duplicate MCP ids and duplicate skill ids', () => {
    expect(() => validateSubagentResources({ mcpServers: [server(), server({ label: 'Clone' })], skills: [] }))
      .toThrow(SubagentResourcesError);
    expect(() => validateSubagentResources({ mcpServers: [], skills: [skill(), skill({ description: '重复' })] }))
      .toThrow(SubagentResourcesError);
  });

  it('reuses the knowledge-draft rules for skill documents', () => {
    expect(() => validateSubagentResources({ mcpServers: [], skills: [skill({ secret: 1 })] })).toThrow('含未知字段');
    for (const id of ['Deploy-Checks', '-deploy', 'deploy_checks']) {
      expect(() => validateSubagentResources({ mcpServers: [], skills: [skill({ id })] })).toThrow('技能需要有效名称');
    }
    expect(() => validateSubagentResources({ mcpServers: [], skills: [skill({ description: '两\n行' })] }))
      .toThrow('技能需要有效名称');
    expect(() => validateSubagentResources({ mcpServers: [], skills: [skill({ body: '' })] }))
      .toThrow('技能需要有效名称');
    expect(() => validateSubagentResources({ mcpServers: [], skills: [skill({ body: 'x'.repeat(8193) })] }))
      .toThrow('技能需要有效名称');
    expect(() => validateSubagentResources({ mcpServers: [], skills: [skill({ body: '密码 password=hunter2 泄露' })] }))
      .toThrow('疑似凭据');
    expect(() => validateSubagentResources({ mcpServers: [], skills: [skill({ body: '见 https://user:pass@example.com/' })] }))
      .toThrow('疑似凭据');
  });

  it('names the error for diagnostics', () => {
    try {
      validateSubagentResources({ mcpServers: [], skills: [], extra: true });
      expect.unreachable('validation must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(SubagentResourcesError);
      expect((error as SubagentResourcesError).name).toBe('SubagentResourcesError');
      expect((error as SubagentResourcesError).issue).toBeTypeOf('string');
      expect((error as SubagentResourcesError).message).toContain('子代理资源快照无效');
    }
  });
});
