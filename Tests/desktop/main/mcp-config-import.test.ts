import { describe, expect, it } from 'vitest';
import { parseMcpConfig } from '../../../apps/desktop/src/main/mcp-config-import.js';

const url = 'https://docs.example.com/mcp';
describe('MCP configuration preview', () => {
  it('supports HTTPS URL, Codex/Pi URL declarations and multiple JSON entries', () => {
    expect(parseMcpConfig(url)).toEqual([{ label: 'docs.example.com', endpoint: url }]);
    for (const cli of ['pi', 'codex']) expect(parseMcpConfig(`${cli} mcp add docs --url ${url}`)).toEqual([{ label: 'docs', endpoint: url }]);
    expect(parseMcpConfig(JSON.stringify({ mcpServers: { docs: { url }, more: { type: 'http', url: 'https://other.example.com/mcp' } } }))).toHaveLength(2);
  });
  it('rejects local commands or credentials instead of discarding sensitive fields', () => {
    expect(() => parseMcpConfig('codex mcp add docs -- npx -y docs')).toThrow('不会执行');
    expect(() => parseMcpConfig(JSON.stringify({ mcpServers: { docs: { url, headers: { Authorization: 'secret' } } } }))).toThrow('不导入');
    expect(() => parseMcpConfig('https://127.0.0.1/mcp')).toThrow('公网域名');
  });
});
