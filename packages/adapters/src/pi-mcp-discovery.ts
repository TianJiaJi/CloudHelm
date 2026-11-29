import { createHash } from 'node:crypto';
import { redactOutput } from '@cloudhelm/core';
import { McpClient, StreamableHttpTransport, type McpFetch } from '@earendil-works/pi-mcp';

const RESPONSE_BYTES = 128 * 1024;
const MAX_TOOLS = 64;
const MAX_PAGES = 4;
const TIMEOUT_MS = 8_000;

export interface DiscoveredMcpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint: boolean;
}

export function mcpToolDigest(tool: DiscoveredMcpTool): string {
  return createHash('sha256').update(JSON.stringify([tool.name, tool.description, tool.readOnlyHint, tool.inputSchema])).digest('hex');
}

function projectTool(value: unknown): DiscoveredMcpTool {
  if (!value || typeof value !== 'object') throw new Error('MCP 工具声明无效');
  const tool = value as Record<string, unknown>;
  if (typeof tool.name !== 'string' || !/^[\w.-]{1,128}$/u.test(tool.name)
    || (tool.description !== undefined && (typeof tool.description !== 'string' || tool.description.length > 1024))
    || !tool.inputSchema || typeof tool.inputSchema !== 'object' || Array.isArray(tool.inputSchema)
    || (tool.inputSchema as Record<string, unknown>).type !== 'object'
    || Buffer.byteLength(JSON.stringify(tool.inputSchema), 'utf8') > 12 * 1024) throw new Error('MCP 工具声明无效');
  return { name: tool.name, description: tool.description as string | undefined, inputSchema: tool.inputSchema as Record<string, unknown>,
    readOnlyHint: (tool.annotations as { readOnlyHint?: unknown } | undefined)?.readOnlyHint === true };
}

/** Discover once, without exposing tools, resources, ambient config or credentials to the model.
 * The caller must supply an egress-controlled HTTP implementation; this adapter never uses global fetch. */
export async function discoverMcpTools(endpoint: string, fetchApproved: McpFetch, signal: AbortSignal): Promise<DiscoveredMcpTool[]> {
  return withConnection(endpoint, fetchApproved, signal, listTools);
}

interface McpCallBinding {
  name: string;
  digest: string;
  argumentsJson: string;
  /** Must consume a current, single-use approval for the exact session, destination and args. */
  consumeAtDispatch(): void;
}

/** Transport boundary only. Not an authorization path and not exposed to Pi or renderer. */
export async function callApprovedMcpTool(endpoint: string, binding: McpCallBinding, fetchApproved: McpFetch, signal: AbortSignal): Promise<{ text: string }> {
  const { name, digest, argumentsJson, consumeAtDispatch } = binding;
  if (!/^[\w.-]{1,128}$/u.test(name) || !/^[\da-f]{64}$/u.test(digest) || typeof argumentsJson !== 'string'
    || Buffer.byteLength(argumentsJson, 'utf8') > 4096 || typeof consumeAtDispatch !== 'function') throw new Error('MCP 调用内容无效');
  const args: unknown = JSON.parse(argumentsJson);
  if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args) !== argumentsJson) throw new Error('MCP 参数未精确绑定');
  let dispatched = false;
  return withConnection(endpoint, fetchApproved, signal, async (client, deadline) => {
    const tool = (await listTools(client, deadline)).find((entry) => entry.name === name);
    if (!tool?.readOnlyHint || mcpToolDigest(tool) !== digest) throw new Error('MCP 工具已变化或未声明只读');
    const result = await client.callTool(name, args as Record<string, unknown>, { signal: deadline });
    deadline.throwIfAborted();
    if (result.isError || !Array.isArray(result.content)) throw new Error('MCP 查询失败');
    const text = redactOutput(result.content.flatMap((block) => block?.type === 'text' && typeof block.text === 'string'
      ? [block.text] : []).join('\n')).slice(0, 12000);
    if (!text.trim()) throw new Error('MCP 未返回可用文本');
    return { text };
  }, (params) => {
    if (dispatched || params?.name !== name || JSON.stringify(params.arguments) !== argumentsJson) throw new Error('MCP 调用超出授权范围');
    consumeAtDispatch();
    dispatched = true;
  });
}

async function withConnection<T>(endpoint: string, fetchApproved: McpFetch, signal: AbortSignal,
  use: (client: McpClient, deadline: AbortSignal) => Promise<T>, dispatch?: (params: Record<string, unknown> | undefined) => void): Promise<T> {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) throw new Error('MCP 地址必须是无凭据的 HTTPS URL');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  deadline.throwIfAborted();
  const client = new McpClient({ name: 'CloudHelm', version: '1', requestTimeoutMs: TIMEOUT_MS, capabilities: {} });
  const transport = new StreamableHttpTransport({ url, maxMessageBytes: RESPONSE_BYTES, openGetStream: false, reconnect: { maxRetries: 0 },
    fetch: async (input, init) => {
      deadline.throwIfAborted();
      const method = init?.method;
      if (String(input) !== url.href || (method !== 'POST' && method !== 'DELETE')) throw new Error('MCP 传输超出授权范围');
      const requestSignal = init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline;
      requestSignal.throwIfAborted();
      if (method === 'POST') {
        const rpc = JSON.parse(String(init?.body)) as { method?: string; params?: Record<string, unknown> };
        if (rpc.method === 'tools/call') {
          if (!dispatch) throw new Error('MCP 调用未获授权');
          dispatch(rpc.params);
        }
      }
      const response = await fetchApproved(input, { ...init, signal: requestSignal, redirect: 'error' });
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {});
        throw new Error('MCP 不允许重定向');
      }
      return response;
    } });
  try {
    await client.connect(transport);
    return await use(client, deadline);
  } finally { await client.close(); }
}

async function listTools(client: McpClient, deadline: AbortSignal): Promise<DiscoveredMcpTool[]> {
  if (!client.serverCapabilities?.tools) return [];
  const result = new Map<string, DiscoveredMcpTool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const value = await client.request<{ tools?: unknown; nextCursor?: unknown }>('tools/list', cursor ? { cursor } : undefined, { signal: deadline });
    if (!value || !Array.isArray(value.tools) || result.size + value.tools.length > MAX_TOOLS) throw new Error('MCP 工具目录无效或超出上限');
    for (const item of value.tools) {
      const tool = projectTool(item);
      if (result.has(tool.name)) throw new Error('MCP 工具重名');
      result.set(tool.name, tool);
    }
    if (value.nextCursor === undefined) return [...result.values()];
    if (typeof value.nextCursor !== 'string' || !value.nextCursor || value.nextCursor.length > 256 || cursors.has(value.nextCursor))
      throw new Error('MCP 目录分页标识无效');
    cursor = value.nextCursor;
    cursors.add(cursor);
  }
  throw new Error('MCP 工具目录超出分页上限');
}
