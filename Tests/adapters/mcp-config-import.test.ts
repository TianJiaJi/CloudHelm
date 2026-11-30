import { describe, expect, it } from 'vitest';
import { parseMcpConfig } from '../../packages/adapters/src/mcp-config-import.js';

const url = 'https://docs.example.com/mcp';

describe('MCP configuration preview', () => {
  it('parses bare HTTPS or loopback URLs and URL CLI declarations across tools', () => {
    expect(parseMcpConfig(url)).toEqual([{ label: 'docs.example.com', kind: 'http', url }]);
    expect(parseMcpConfig('http://localhost:3333/mcp'))
      .toEqual([{ label: 'localhost:3333', kind: 'http', url: 'http://localhost:3333/mcp' }]);
    for (const cli of [`pi mcp add docs --url ${url}`, `codex mcp add docs --url ${url}`,
      `claude mcp add --transport http docs ${url}`, `gemini mcp add --transport http docs ${url}`]) {
      expect(parseMcpConfig(cli)).toEqual([{ label: 'docs', kind: 'http', url }]);
    }
    expect(() => parseMcpConfig(`pi mcp add docs --url http://docs.example.com/mcp`)).toThrow('HTTP MCP 服务器仅允许回环地址');
    expect(() => parseMcpConfig('https://user:pass@docs.example.com/mcp')).toThrow('不得包含凭据、查询或片段');
  });

  it('keeps npx-style local commands as declarative stdio drafts, never executing them', () => {
    expect(parseMcpConfig(JSON.stringify({ playwright: { type: 'local', command: ['npx', '-y', '@playwright/mcp@latest'], enabled: true } })))
      .toEqual([{ label: 'playwright', kind: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'], enabled: true }]);
    expect(parseMcpConfig(JSON.stringify({ mcpServers: { docs: { type: 'stdio', command: 'uvx',
      args: ['mcp-server-fetch'], env: { HOME: '/srv', TOKEN: '${SECRET}' }, cwd: '/srv/app' } } })))
      .toEqual([{ label: 'docs', kind: 'stdio', command: 'uvx', args: ['mcp-server-fetch'],
        env: { HOME: '/srv', TOKEN: '${SECRET}' }, cwd: '/srv/app', enabled: true }]);
    expect(() => parseMcpConfig(JSON.stringify({ docs: { type: 'local', command: [] } }))).toThrow('MCP 配置无效');
    expect(() => parseMcpConfig(JSON.stringify({ docs: { type: 'local', command: [42] } }))).toThrow('MCP 配置无效');
    expect(() => parseMcpConfig(JSON.stringify({ docs: { type: 'local' } }))).toThrow('MCP 配置无效');
  });

  it('accepts http servers in wrapped, snake_cased and bare mappings with alias types', () => {
    expect(parseMcpConfig(JSON.stringify({ mcpServers: { docs: { type: 'http', url }, more: { type: 'remote', url: 'https://other.example.com/mcp' } } })))
      .toEqual([{ label: 'docs', kind: 'http', url, enabled: true },
        { label: 'more', kind: 'http', url: 'https://other.example.com/mcp', enabled: true }]);
    expect(parseMcpConfig(JSON.stringify({ mcp_servers: { context7: { type: 'streamable-http', url: 'https://mcp.context7.com/mcp' } } })))
      .toEqual([{ label: 'context7', kind: 'http', url: 'https://mcp.context7.com/mcp', enabled: true }]);
    expect(parseMcpConfig(JSON.stringify({ mixed: { command: 'npx', args: ['-y', 'docs'] }, direct: { url } })))
      .toEqual([{ label: 'mixed', kind: 'stdio', command: 'npx', args: ['-y', 'docs'], enabled: true },
        { label: 'direct', kind: 'http', url, enabled: true }]);
    expect(parseMcpConfig(JSON.stringify({ docs: { type: 'http', url, headers: { 'X-Api-Key': 'literal' }, enabled: false } })))
      .toEqual([{ label: 'docs', kind: 'http', url, headers: { 'X-Api-Key': 'literal' }, enabled: false }]);
  });

  it('rejects unsupported shapes, fields, types and sizes instead of discarding sensitive data', () => {
    expect(() => parseMcpConfig('codex mcp add docs -- npx -y docs')).toThrow('支持服务器地址、添加命令或 mcpServers JSON');
    expect(() => parseMcpConfig(JSON.stringify({ docs: { url, oauth: true } }))).toThrow('MCP 配置含不支持的字段');
    expect(() => parseMcpConfig(JSON.stringify({ docs: { command: 'npx', windowsHide: true } }))).toThrow('MCP 配置含不支持的字段');
    expect(() => parseMcpConfig(JSON.stringify({ docs: { type: 'sse', url } }))).toThrow('不支持的 MCP 服务器类型：sse');
    expect(() => parseMcpConfig(JSON.stringify({ docs: { url, enabled: 'yes' } }))).toThrow('MCP 配置无效');
    expect(() => parseMcpConfig('{"docs": {"url": "https://docs.example.com/mcp"} // comment}')).toThrow('JSON 格式无效');
    expect(() => parseMcpConfig('{"foo": "bar"}')).toThrow('JSON 需包含 mcpServers/mcp_servers 对象或裸服务器映射');
    expect(() => parseMcpConfig(JSON.stringify({ mcpServers: {} }))).toThrow('一次可预览 1–12 个服务器');
    expect(() => parseMcpConfig('x'.repeat(24_001))).toThrow('请输入不超过 24 KB 的 MCP 配置');
    expect(() => parseMcpConfig('   ')).toThrow('请输入不超过 24 KB 的 MCP 配置');
  });

  it('bounds one preview to twelve servers', () => {
    const twelve = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`svc${index}`, { url: `https://svc${index}.example.com/mcp` }]));
    expect(parseMcpConfig(JSON.stringify({ mcpServers: twelve }))).toHaveLength(12);
    const thirteen = { ...twelve, extra: { url: 'https://extra.example.com/mcp' } };
    expect(() => parseMcpConfig(JSON.stringify({ mcpServers: thirteen }))).toThrow('一次可预览 1–12 个服务器');
  });
});
