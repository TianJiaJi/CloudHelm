import { describe, expect, it } from 'vitest';
import { publicMcpAddresses, validatePublicMcpEndpoint } from '../../packages/adapters/src/mcp-public-fetch.js';

describe('MCP public destination policy', () => {
  it('rejects IP literals, non-HTTPS destinations, credentials, queries and custom ports', () => {
    for (const endpoint of ['https://127.0.0.1/mcp', 'https://[::1]/mcp', 'https://0x7f000001/mcp',
      'https://localhost/mcp', 'http://docs.example.com/mcp', 'https://docs.example.com:9443/mcp',
      'https://user:pass@docs.example.com/mcp', 'https://docs.example.com/mcp?q=key', 'https://docs.example.com/mcp#fragment']) {
      expect(() => validatePublicMcpEndpoint(endpoint)).toThrow('HTTPS 公网域名');
    }
    expect(validatePublicMcpEndpoint('https://DOCS.example.com/mcp').href).toBe('https://docs.example.com/mcp');
  });

  it('rejects a mixed DNS answer as a whole and refuses non-routable ranges', () => {
    for (const address of ['127.1.0.2', '10.0.0.2', '169.254.169.254', '172.31.1.2', '192.168.1.2',
      '100.64.0.1', '198.19.0.4', '192.0.0.8', '224.0.0.2', '240.0.0.2', '::ffff:127.0.0.1']) {
      expect(() => publicMcpAddresses(['8.8.8.8', address])).toThrow('非公网');
    }
    expect(() => publicMcpAddresses([])).toThrow('非公网');
    expect(publicMcpAddresses(['8.8.8.8', '1.1.1.1'])).toEqual(['8.8.8.8', '1.1.1.1']);
  });
});
