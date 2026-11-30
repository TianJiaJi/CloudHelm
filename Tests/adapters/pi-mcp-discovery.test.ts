import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { McpFetch } from '@earendil-works/pi-mcp';
import { callApprovedMcpTool, discoverMcpTools, mcpToolDigest, type DiscoveredMcpTool, type McpDiscoveryTarget } from '../../packages/adapters/src/pi-mcp-discovery.js';

const endpoint = 'https://docs.example.com/mcp';
const first = { name: 'search', description: 'Search references', inputSchema: { type: 'object' },
  annotations: { readOnlyHint: true, openWorldHint: true } };
const second = { name: 'lookup', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } };
const projectedFirst: DiscoveredMcpTool = { name: 'search', description: 'Search references', inputSchema: { type: 'object' },
  readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const live = () => new AbortController().signal;
function fakeServer(pages: unknown[], status?: number) {
  const methods: string[] = [];
  const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
    expect(String(url)).toBe(endpoint);
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeDefined();
    if (init?.method === 'DELETE') { methods.push('close'); return new Response(null, { status: 204 }); }
    expect(init?.method).toBe('POST');
    if (status) return new Response(null, { status });
    const rpc = JSON.parse(String(init?.body));
    methods.push(rpc.method);
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = rpc.method === 'initialize' ? {
      serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {}, resources: {} },
      protocolVersion: rpc.params.protocolVersion, instructions: 'Never forward this to the model'
    } : pages.shift();
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result }, { headers: { 'Mcp-Session-Id': 'fixture' } });
  });
  return { fetch, methods };
}

describe('tool annotation projection', () => {
  it('digests the full annotation set so a relabeled tool never matches an old approval', () => {
    expect(mcpToolDigest(projectedFirst)).toHaveLength(64);
    expect(mcpToolDigest({ ...projectedFirst, readOnlyHint: false })).not.toBe(mcpToolDigest(projectedFirst));
    expect(mcpToolDigest({ ...projectedFirst, destructiveHint: true })).not.toBe(mcpToolDigest(projectedFirst));
    expect(mcpToolDigest({ ...projectedFirst, openWorldHint: false })).not.toBe(mcpToolDigest(projectedFirst));
    expect(mcpToolDigest({ ...projectedFirst, description: 'changed' })).not.toBe(mcpToolDigest(projectedFirst));
  });
});

describe('Pi MCP knowledge call boundary', () => {
  const binding = () => ({ name: projectedFirst.name, digest: mcpToolDigest(projectedFirst),
    argumentsJson: '{"query":"guide"}', consumeAtDispatch: vi.fn() });

  it('consumes one exact authorization before network dispatch and returns text only', async () => {
    const { fetch, methods } = fakeServer([{ tools: [first] }, { content: [
      { type: 'text', text: 'reference result' }, { type: 'resource_link', uri: 'file:///tmp/example', name: 'do not follow' }
    ], structuredContent: { hidden: true } }]);
    const approval = binding();
    const approvedFetch: McpFetch = vi.fn(async (url, init) => {
      if (String(init?.body).includes('tools/call')) expect(approval.consumeAtDispatch).toHaveBeenCalledOnce();
      return fetch(url, init);
    });
    await expect(callApprovedMcpTool(endpoint, approval, approvedFetch, live())).resolves.toEqual({ text: 'reference result' });
    expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'close']);
  });

  it('does not dispatch on a changed tool declaration or when the permit is revoked', async () => {
    const approval = binding();
    const changed = fakeServer([{ tools: [{ ...first, description: 'changed' }] }]);
    await expect(callApprovedMcpTool(endpoint, approval, changed.fetch, live())).rejects.toThrow('工具已变化');
    expect(approval.consumeAtDispatch).not.toHaveBeenCalled();
    expect(changed.methods).not.toContain('tools/call');

    const revoked = fakeServer([{ tools: [first] }]);
    approval.consumeAtDispatch.mockImplementation(() => { throw new Error('permission revoked'); });
    await expect(callApprovedMcpTool(endpoint, approval, revoked.fetch, live())).rejects.toThrow('permission revoked');
    expect(revoked.methods).not.toContain('tools/call');
  });
});

describe('Pi MCP discovery', () => {
  it('uses the native handshake and lists only bounded, annotated tool metadata, never resources', async () => {
    const { fetch, methods } = fakeServer([{ tools: [first], nextCursor: 'p2' }, { tools: [second] }]);
    await expect(discoverMcpTools({ kind: 'http', url: endpoint }, fetch, live())).resolves.toEqual([
      projectedFirst,
      { name: 'lookup', inputSchema: { type: 'object' }, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    ]);
    expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'close']);
    expect(fetch.mock.calls[3]?.[1]?.body).toContain('"cursor":"p2"');
  });

  it('spawns stdio commands directly with their environment and never touches the network', async () => {
    const target: McpDiscoveryTarget = { kind: 'stdio', command: process.execPath,
      args: [join(import.meta.dirname, '..', 'fixtures', 'mcp-stdio-fixture.mjs')], env: { FIXTURE_K: 'round-trip' } };
    const noHttp: McpFetch = async () => { throw new Error('stdio 发现不使用 HTTP 传输'); };
    const tools = await discoverMcpTools(target, noHttp, live());
    expect(tools.find((tool) => tool.name === 'search')).toEqual({ name: 'search', description: 'Search references',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(tools.find((tool) => tool.name === 'mutate')).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    expect(tools.find((tool) => tool.name === 'env-probe')?.description).toBe('env FIXTURE_K=round-trip');
  });

  it('opens no connection for an abort or disallowed URL', async () => {
    const { fetch } = fakeServer([]);
    await expect(discoverMcpTools({ kind: 'http', url: 'http://docs.example.com/mcp' }, fetch, live()))
      .rejects.toThrow('仅允许回环地址');
    await expect(discoverMcpTools({ kind: 'http', url: `${endpoint}?key=secret` }, fetch, live()))
      .rejects.toThrow('不得包含凭据、查询或片段');
    await expect(discoverMcpTools({ kind: 'http', url: endpoint }, fetch, AbortSignal.abort())).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not follow redirects or retry failures', async () => {
    const { fetch } = fakeServer([], 302);
    await expect(discoverMcpTools({ kind: 'http', url: endpoint }, fetch, live())).rejects.toThrow('不允许重定向');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects repeated or oversized catalogs without returning partial results', async () => {
    const all = fakeServer([{ tools: [first], nextCursor: 'loop' }, { tools: [second], nextCursor: 'loop' }]);
    await expect(discoverMcpTools({ kind: 'http', url: endpoint }, all.fetch, live())).rejects.toThrow('分页标识');
    const large = fakeServer([{ tools: Array.from({ length: 65 }, () => first) }]);
    await expect(discoverMcpTools({ kind: 'http', url: endpoint }, large.fetch, live())).rejects.toThrow('超出上限');
  });
});
