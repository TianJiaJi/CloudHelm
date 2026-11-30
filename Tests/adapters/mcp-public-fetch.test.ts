import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpFetch } from '../../packages/adapters/src/mcp-public-fetch.js';

const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve())); });

async function loopbackServer(respond: (request: IncomingMessage, write: (status: number, headers: Record<string, string>, body: string) => void) => void): Promise<string> {
  const server = createServer((request, response) => {
    respond(request, (status, headers, body) => { response.writeHead(status, headers); response.end(body); });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

describe('MCP destination-bound fetch', () => {
  it('binds loopback http and public https endpoints at construction and rejects disallowed destinations', async () => {
    expect(typeof await createMcpFetch('http://127.0.0.1:1/mcp', new AbortController().signal)).toBe('function');
    expect(typeof await createMcpFetch('https://docs.example.com/mcp', new AbortController().signal)).toBe('function');
    for (const endpoint of ['not a url', 'ftp://docs.example.com/mcp', 'http://docs.example.com/mcp',
      'https://user:pass@docs.example.com/mcp', 'https://docs.example.com/mcp?key=1']) {
      await expect(createMcpFetch(endpoint, new AbortController().signal)).rejects.toThrow();
    }
  });

  it('rejects reserved or malformed custom headers before any connection', async () => {
    const cases: Record<string, string>[] = [{ Host: 'evil.example.com' }, { 'Proxy-Authorization': 'Basic x' },
      { 'Bad Name': 'x' }, { empty: '' }, { 'X-Long': 'x'.repeat(4097) }];
    for (const headers of cases) {
      await expect(createMcpFetch('https://docs.example.com/mcp', new AbortController().signal, headers))
        .rejects.toThrow('MCP 自定义请求头无效');
    }
  });

  it('serves a loopback roundtrip with identity encoding and merged custom headers', async () => {
    const seen: Array<{ method?: string; url?: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];
    const endpoint = await loopbackServer((request, write) => {
      let body = '';
      request.on('data', (chunk) => { body += String(chunk); });
      request.on('end', () => { seen.push({ method: request.method, url: request.url, headers: request.headers, body });
        if (request.url === '/mcp') write(200, { 'content-type': 'application/json' }, JSON.stringify({ ok: true, echo: body }));
        else write(404, {}, ''); });
    });
    const fetch = await createMcpFetch(endpoint, new AbortController().signal, { 'X-Custom': 'one' });
    const response = await fetch(endpoint, { method: 'POST', body: '{"jsonrpc":"2.0"}' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, echo: '{"jsonrpc":"2.0"}' });
    expect(seen[0]!.method).toBe('POST');
    expect(seen[0]!.url).toBe('/mcp');
    expect(seen[0]!.headers['x-custom']).toBe('one');
    expect(seen[0]!.headers['accept-encoding']).toBe('identity');
    expect(seen[0]!.headers['content-length']).toBe(String(Buffer.byteLength('{"jsonrpc":"2.0"}')));
    expect(seen[0]!.headers['host']).toContain('127.0.0.1'); // node fills the destination host; custom values cannot override it
  });

  it('pins the request surface to the bound URL, POST/DELETE and bounded bodies', async () => {
    const endpoint = await loopbackServer((_request, write) => write(204, {}, ''));
    const fetch = await createMcpFetch(endpoint, new AbortController().signal);
    await expect(fetch(`${endpoint}/other`, { method: 'POST' })).rejects.toThrow('MCP 传输超出授权范围');
    await expect(fetch(endpoint, { method: 'GET' })).rejects.toThrow('MCP 传输超出授权范围');
    await expect(fetch(endpoint, { method: 'POST', body: 'x'.repeat(128 * 1024 + 1) })).rejects.toThrow('MCP 请求体无效');
    await expect(fetch(endpoint, { method: 'POST', headers: new Headers({ host: 'evil.example.com' }) }))
      .rejects.toThrow('MCP 请求包含不支持的头字段');
    const response = await fetch(endpoint, { method: 'POST', body: '{}' });
    expect(response.status).toBe(204);
  });

  it('fails fast when the destination refuses the connection', async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const endpoint = `https://127.0.0.1:${port}/mcp`;
    const fetch = await createMcpFetch(endpoint, new AbortController().signal);
    await expect(fetch(endpoint, { method: 'POST', body: '{}' })).rejects.toThrow('MCP 连接失败');
  });

  it('rejects redirect and compressed responses instead of following them', async () => {
    const redirecting = await loopbackServer((_request, write) => write(302, { location: 'https://elsewhere.example.com/mcp' }, ''));
    const redirectFetch = await createMcpFetch(redirecting, new AbortController().signal);
    await expect(redirectFetch(redirecting, { method: 'POST', body: '{}' })).rejects.toThrow('MCP 响应无效或包含重定向');
    const compressing = await loopbackServer((_request, write) => write(200, { 'content-encoding': 'gzip' }, ''));
    const compressFetch = await createMcpFetch(compressing, new AbortController().signal);
    await expect(compressFetch(compressing, { method: 'POST', body: '{}' })).rejects.toThrow('MCP 响应无效或包含重定向');
  });
});
