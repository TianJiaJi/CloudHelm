import { isJsonRpcNotification, isJsonRpcRequest, isJsonRpcResponse,
  type JsonRpcId, type JsonRpcMessage, type McpTransport } from '@earendil-works/pi-mcp';
import { mcpToolDigest, projectMcpTool } from './pi-mcp-discovery.js';

/** Filter runtime declarations with the exact digest reviewed in settings.
 * Pi receives neither hidden tools nor unreviewed server instructions/resources. */
export function approvedMcpTransport(transport: McpTransport,
  approvals: readonly { name: string; digest: string }[]): McpTransport {
  const approved = new Map(approvals.map(({ name, digest }) => [name, digest]));
  const available = new Set<string>();
  const requests = new Map<JsonRpcId, { method: string; generation: number }>();
  let generation = 0;

  function project(message: JsonRpcMessage): JsonRpcMessage {
    if (isJsonRpcNotification(message) && message.method === 'notifications/tools/list_changed') {
      available.clear(); generation++;
    }
    if (!isJsonRpcResponse(message)) return message;
    const request = requests.get(message.id);
    requests.delete(message.id);
    if (!request || !('result' in message) || !message.result || typeof message.result !== 'object') return message;
    const result = message.result as Record<string, unknown>;
    if (request.method === 'initialize') {
      const capabilities = result.capabilities as { tools?: unknown } | undefined;
      return { ...message, result: { ...result, instructions: undefined,
        capabilities: capabilities?.tools ? { tools: capabilities.tools } : {} } };
    }
    if (request.method !== 'tools/list') return message;
    const tools = request.generation === generation && Array.isArray(result.tools) ? result.tools.filter((raw) => {
      try {
        const tool = projectMcpTool(raw);
        if (approved.get(tool.name) !== mcpToolDigest(tool)) return false;
        available.add(tool.name);
        return true;
      } catch { return false; }
    }) : [];
    return { ...message, result: { ...result, tools } };
  }
  return {
    start: () => transport.start(),
    close: () => { available.clear(); requests.clear(); return transport.close(); },
    onMessage: (listener) => transport.onMessage((message) => listener(project(message))),
    onClose: (listener) => transport.onClose(() => { available.clear(); requests.clear(); listener(); }),
    onError: (listener) => transport.onError(listener),
    setProtocolVersion: (version) => transport.setProtocolVersion?.(version),
    async send(message, options) {
      if (!isJsonRpcRequest(message)) return transport.send(message, options);
      const { method, id } = message;
      const params = message.params as Record<string, unknown> | undefined;
      if (method === 'tools/call' && typeof params?.name === 'string' && available.has(params.name))
        return transport.send(message, options);
      if (method !== 'initialize' && method !== 'tools/list' && method !== 'ping')
        throw new Error('此 MCP 请求不在已审核的工具范围内');
      if (method === 'tools/list' && !params?.cursor) { available.clear(); generation++; }
      if (method === 'ping') return transport.send(message, options);
      requests.set(id, { method, generation });
      const forget = () => requests.delete(id);
      options?.signal?.addEventListener('abort', forget, { once: true });
      try { await transport.send(message, options); }
      catch (error) { forget(); throw error; }
    }
  };
}
