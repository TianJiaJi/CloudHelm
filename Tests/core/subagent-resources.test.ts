import { describe, expect, it } from 'vitest';
import { parseMcpHttpUrl, SUBAGENT_MCP_ENV_MAX, SUBAGENT_MCP_SERVERS_MAX, SUBAGENT_SKILLS_MAX, SubagentResourcesError,
  validateSubagentMcpServer, validateSubagentResources,
  type SubagentMcpHttpServer, type SubagentMcpServer, type SubagentMcpStdioServer } from '../../packages/core/src/subagent-resources.js';

const UUID = '01234567-89ab-cdef-0123-456789abcdef';

function asStdio(value: SubagentMcpServer): SubagentMcpStdioServer {
  if (value.kind !== 'stdio') throw new Error('expected a stdio server');
  return value;
}
function asHttp(value: SubagentMcpServer): SubagentMcpHttpServer {
  if (value.kind !== 'http') throw new Error('expected an http server');
  return value;
}

function httpServer(overrides: Record<string, unknown> = {}) {
  return { id: UUID, label: 'Docs', kind: 'http', url: 'https://docs.example.com/mcp', ...overrides };
}
function stdioServer(overrides: Record<string, unknown> = {}) {
  return { id: UUID, label: 'Docs', kind: 'stdio', command: 'npx', args: ['-y', 'docs-mcp'], env: { API_HOST: 'internal' }, cwd: 'C:\\srv', ...overrides };
}
function skill(overrides: Record<string, unknown> = {}) {
  return { id: 'deploy-checks', description: '部署前检查清单', body: '逐项核对回滚与备份。', ...overrides };
}
function snapshot(overrides: Record<string, unknown> = {}) {
  return { mcpServers: [httpServer()], skills: [skill()], ...overrides };
}

describe('subagent resource snapshot validation', () => {
  it('accepts well-formed http and stdio snapshots and keeps the closed-world field sets', () => {
    expect(validateSubagentResources(snapshot())).toEqual({ mcpServers: [httpServer()], skills: [skill()] });
    expect(validateSubagentResources({ mcpServers: [stdioServer()], skills: [] })).toEqual({ mcpServers: [stdioServer()], skills: [] });
  });

  it('rejects non-objects, arrays and unknown top-level fields', () => {
    for (const bad of [undefined, null, 'x', 7, [], { mcpServers: [], skills: [], extra: 1 }]) {
      expect(() => validateSubagentResources(bad)).toThrow(SubagentResourcesError);
    }
  });

  it('enforces the connector and skill library caps', () => {
    const batchId = (index: number): string => `01234567-89ab-cdef-0123-456789abcd${String(index).padStart(2, '0')}`;
    expect(() => validateSubagentResources({ mcpServers: Array.from({ length: SUBAGENT_MCP_SERVERS_MAX },
      (_, index) => httpServer({ id: batchId(index) })), skills: [] })).not.toThrow();
    expect(() => validateSubagentResources({ mcpServers: Array.from({ length: SUBAGENT_MCP_SERVERS_MAX + 1 },
      (_, index) => httpServer({ id: batchId(index) })), skills: [] })).toThrow(SubagentResourcesError);
    expect(() => validateSubagentResources({ mcpServers: [], skills: Array.from({ length: SUBAGENT_SKILLS_MAX },
      (_, index) => skill({ id: `skill-${index}` })) })).not.toThrow();
    expect(() => validateSubagentResources({ mcpServers: [], skills: Array.from({ length: SUBAGENT_SKILLS_MAX + 1 },
      (_, index) => skill({ id: `skill-${index}` })) })).toThrow(SubagentResourcesError);
    expect(() => validateSubagentResources({ mcpServers: 'nope', skills: [] })).toThrow(SubagentResourcesError);
    expect(() => validateSubagentResources({ mcpServers: [], skills: {} })).toThrow(SubagentResourcesError);
  });

  it('rejects duplicate MCP ids and duplicate skill ids', () => {
    expect(() => validateSubagentResources({ mcpServers: [httpServer(), httpServer({ label: 'Clone' })], skills: [] }))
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
    expect(validateSubagentResources({ mcpServers: [], skills: [skill({ body: 'x'.repeat(8193) })] }).skills[0]!.body)
      .toHaveLength(8193);
    expect(() => validateSubagentResources({ mcpServers: [], skills: [skill({ body: 'x'.repeat(32 * 1024 + 1) })] }))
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

describe('MCP endpoint policy', () => {
  it('allows https anywhere and plain http only on loopback hosts, ports included', () => {
    expect(parseMcpHttpUrl('https://docs.example.com/mcp').href).toBe('https://docs.example.com/mcp');
    expect(parseMcpHttpUrl('https://docs.example.com:8443/mcp').href).toBe('https://docs.example.com:8443/mcp');
    for (const loopback of ['http://localhost/mcp', 'http://localhost:3333/mcp', 'http://127.0.0.1/mcp',
      'http://127.10.20.30:9/mcp', 'http://[::1]/mcp']) {
      expect(parseMcpHttpUrl(loopback).href).toBe(loopback);
    }
  });

  it('rejects non-http schemes, non-loopback plain http, credentials, queries and fragments', () => {
    for (const bad of ['', 'not a url', 'ftp://docs.example.com/mcp', 'file:///tmp']) {
      expect(() => parseMcpHttpUrl(bad)).toThrow('MCP 服务器地址');
    }
    expect(() => parseMcpHttpUrl('http://docs.example.com/mcp')).toThrow('HTTP MCP 服务器仅允许回环地址');
    expect(() => parseMcpHttpUrl('http://128.1.1.1/mcp')).toThrow('HTTP MCP 服务器仅允许回环地址');
    for (const bad of ['https://user:pass@docs.example.com/mcp', 'https://docs.example.com/mcp?key=secret', 'https://docs.example.com/mcp#section']) {
      expect(() => parseMcpHttpUrl(bad)).toThrow('MCP 服务器地址不得包含凭据、查询或片段');
    }
  });
});

describe('single MCP server validation', () => {
  it('validates identity, label and rejects unknown fields with plain field-level errors', () => {
    expect(validateSubagentMcpServer(httpServer())).toEqual(httpServer());
    expect(validateSubagentMcpServer(stdioServer())).toEqual(stdioServer());
    try {
      validateSubagentMcpServer({ ...httpServer(), kind: 'grpc' });
      expect.unreachable('validation must throw');
    } catch (error) {
      expect(error).not.toBeInstanceOf(SubagentResourcesError);
      expect((error as Error).message).toBe('MCP 服务器类型无效');
    }
    expect(() => validateSubagentMcpServer(httpServer({ extra: true }))).toThrow('MCP 服务器 含未知字段');
    expect(() => validateSubagentMcpServer(stdioServer({ extra: true }))).toThrow('MCP 服务器 含未知字段');
    for (const id of ['', 'not-a-uuid', `${UUID}x`, 7]) {
      expect(() => validateSubagentMcpServer(httpServer({ id }))).toThrow('MCP 服务器 id 无效');
    }
    for (const label of ['', 'x'.repeat(65), 'bad\u0001label']) {
      expect(() => validateSubagentMcpServer(httpServer({ label }))).toThrow('MCP 服务器名称无效');
    }
    expect(() => validateSubagentMcpServer([httpServer()])).toThrow('MCP 服务器必须是对象');
  });

  it('bounds stdio commands, args, env and working directories', () => {
    for (const bad of ['', 'x'.repeat(513), 'bad\u0001command']) {
      expect(() => validateSubagentMcpServer(stdioServer({ command: bad }))).toThrow('MCP command 无效');
    }
    for (const bad of ['', [], ['ok', ''], ['ok', 'bad\u0001arg'], Array.from({ length: 65 }, () => 'a'), 'args']) {
      expect(() => validateSubagentMcpServer(stdioServer({ args: bad }))).toThrow('MCP args 无效');
    }
    expect(() => validateSubagentMcpServer(stdioServer({ env: {} }))).toThrow('MCP 环境变量无效');
    expect(() => validateSubagentMcpServer(stdioServer({ env: { 'BAD\u0001NAME': 'value' } }))).toThrow('MCP 环境变量名无效');
    expect(() => validateSubagentMcpServer(stdioServer({ env: { 'BAD=NAME': 'value' } }))).toThrow('MCP 环境变量名无效');
    expect(() => validateSubagentMcpServer(stdioServer({ env: { TOKEN: 'value\u0000x' } }))).toThrow('MCP 环境变量无效');
    expect(() => validateSubagentMcpServer(stdioServer({ env: Object.fromEntries(Array.from({ length: SUBAGENT_MCP_ENV_MAX + 1 },
      (_, index) => [`KEY_${index}`, 'value'])) }))).toThrow('MCP 环境变量无效');
    expect(asStdio(validateSubagentMcpServer(stdioServer({ env: { NOTE: 'two\nlines' } }))).env).toEqual({ NOTE: 'two\nlines' }); // values stay literal
    expect(() => validateSubagentMcpServer(stdioServer({ cwd: '' }))).toThrow('MCP 工作目录无效');
    expect(() => validateSubagentMcpServer(stdioServer({ cwd: 'bad\u0001path' }))).toThrow('MCP 工作目录无效');
  });

  it('validates http urls and custom headers inside servers', () => {
    for (const bad of ['', 'x'.repeat(2049), 'https://docs.example.com/m\u0001cp', 'no\u0001url']) {
      expect(() => validateSubagentMcpServer(httpServer({ url: bad }))).toThrow('MCP 服务器地址无效');
    }
    expect(() => validateSubagentMcpServer(httpServer({ url: 'http://docs.example.com/mcp' })))
      .toThrow('HTTP MCP 服务器仅允许回环地址');
    expect(asHttp(validateSubagentMcpServer(httpServer({ url: 'http://127.0.0.1:3333/mcp' }))).url).toBe('http://127.0.0.1:3333/mcp');
    expect(() => validateSubagentMcpServer(httpServer({ headers: { 'Bad Name': 'value' } }))).toThrow('MCP 自定义请求头无效');
    expect(() => validateSubagentMcpServer(httpServer({ headers: { Empty: '' } }))).toThrow('MCP 自定义请求头无效');
    expect(() => validateSubagentMcpServer(httpServer({ headers: { X: 'value\u0000x' } }))).toThrow('MCP 自定义请求头无效');
    expect(() => validateSubagentMcpServer(httpServer({ headers: { 'X-Note': 'two\nlines' } }))).toThrow('MCP 自定义请求头无效');
    expect(() => validateSubagentMcpServer(httpServer({ headers: Object.fromEntries(Array.from({ length: 33 },
      (_, index) => [`X-Key-${index}`, 'value'])) }))).toThrow('MCP 自定义请求头无效');
    expect(asHttp(validateSubagentMcpServer(httpServer({ headers: { 'X-Api-Key': 'literal' } }))).headers)
      .toEqual({ 'X-Api-Key': 'literal' });
  });
});
