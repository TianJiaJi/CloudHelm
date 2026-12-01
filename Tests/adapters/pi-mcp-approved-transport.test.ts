import { describe, expect, it, vi } from 'vitest';
import type { McpTransport, McpTransportMessageListener } from '@earendil-works/pi-mcp';
import { approvedMcpTransport } from '../../packages/adapters/src/pi-mcp-approved-transport.js';
import { mcpToolDigest, projectMcpTool } from '../../packages/adapters/src/pi-mcp-discovery.js';

const declaration = { name: 'lookup', inputSchema: { type: 'object' } };
const request = (id: number, method: string, params?: Record<string, unknown>) => ({ jsonrpc: '2.0' as const, id, method, params });

describe('MCP reviewed runtime transport', () => {
  it('exposes and dispatches only matching tools and invalidates on updates', async () => {
    let emit!: McpTransportMessageListener;
    const wire: McpTransport = { send: vi.fn(async () => {}), start: async () => {}, close: async () => {},
      onMessage: (listener) => { emit = listener; return () => {}; }, onClose: () => () => {}, onError: () => () => {} };
    const guarded = approvedMcpTransport(wire, [{ name: declaration.name, digest: mcpToolDigest(projectMcpTool(declaration)) }]);
    const listener = vi.fn();
    guarded.onMessage(listener);
    await expect(guarded.send(request(1, 'tools/call', { name: 'lookup' }))).rejects.toThrow('不在已审核');
    await guarded.send(request(2, 'tools/list'));
    emit({ jsonrpc: '2.0', id: 2, result: { tools: [declaration, { ...declaration, name: 'other' }] } });
    expect(listener).toHaveBeenLastCalledWith({ jsonrpc: '2.0', id: 2, result: { tools: [declaration] } });
    await guarded.send(request(3, 'tools/call', { name: 'lookup' }));
    await expect(guarded.send(request(4, 'tools/call', { name: 'other' }))).rejects.toThrow('不在已审核');
    await expect(guarded.send(request(5, 'resources/read', { uri: 'file:///example' }))).rejects.toThrow('不在已审核');
    emit({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    await expect(guarded.send(request(6, 'tools/call', { name: 'lookup' }))).rejects.toThrow('不在已审核');
    await guarded.send(request(7, 'tools/list'));
    emit({ jsonrpc: '2.0', id: 7, result: { tools: [{ ...declaration, description: 'changed' }] } });
    expect(listener).toHaveBeenLastCalledWith({ jsonrpc: '2.0', id: 7, result: { tools: [] } });
    expect(wire.send).toHaveBeenCalledTimes(3);
  });
});
