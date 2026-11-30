import { randomUUID } from 'node:crypto';
import { ipcMain } from 'electron';
import { createPublicMcpFetch, discoverMcpTools, mcpToolDigest, validatePublicMcpEndpoint, type DiscoveredMcpTool, type SqliteStore } from '@cloudhelm/adapters';
import { parseMcpConfig } from './mcp-config-import.js';
import type { McpConnectorView, McpSettingsAction } from '@cloudhelm/contracts';

type Store = Pick<SqliteStore, 'get' | 'put' | 'list' | 'remove'>;
type Tool = DiscoveredMcpTool & { digest: string; allowed: boolean };
type Connector = Omit<McpConnectorView, 'tools'> & { revision: number; tools: Tool[] };
const BUCKET = 'mcp-connectors';
const MAX_CONNECTORS = 12;

async function discover(endpoint: string, signal: AbortSignal): Promise<DiscoveredMcpTool[]> {
  return discoverMcpTools(endpoint, await createPublicMcpFetch(endpoint, signal), signal);
}

function parseAction(value: unknown): McpSettingsAction {
  if (!value || typeof value !== 'object') throw new Error('无效的 MCP 设置操作');
  const input = value as Record<string, unknown>;
  if (input.kind === 'add') {
    const draft = input.draft as Record<string, unknown> | undefined;
    const label = typeof draft?.label === 'string' ? draft.label.trim() : '';
    if (!label || label.length > 64 || /[\u0000-\u001f\u007f]/u.test(label) || typeof draft?.endpoint !== 'string' || draft.endpoint.length > 2048)
      throw new Error('请填写有效的连接器名称和 HTTPS 地址');
    return { kind: 'add', draft: { label, endpoint: validatePublicMcpEndpoint(draft.endpoint.trim()).href } };
  }
  const id = input.id;
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/u.test(id)) throw new Error('无效的 MCP 连接器');
  if (input.kind === 'remove' || input.kind === 'discover') return { kind: input.kind, id };
  if (input.kind === 'enabled' && typeof input.enabled === 'boolean') return { kind: 'enabled', id, enabled: input.enabled };
  if (input.kind === 'allow' && typeof input.enabled === 'boolean' && typeof input.name === 'string' && /^[\w.-]{1,128}$/u.test(input.name)
    && typeof input.digest === 'string' && /^[\da-f]{64}$/u.test(input.digest))
    return { kind: 'allow', id, name: input.name, digest: input.digest, enabled: input.enabled };
  throw new Error('无效的 MCP 设置操作');
}

/** Desktop-owned settings and discovery. No session or model tool is wired here. */
export class McpSettingsAuthority {
  private readonly active = new Map<string, AbortController>();
  constructor(private readonly store: Store, private readonly lookup = discover) {}

  list(): McpConnectorView[] {
    return this.store.list<Connector>(BUCKET).map(({ id, label, endpoint, enabled, tools }) => ({ id, label, endpoint, enabled,
      tools: tools.map(({ name, description, digest, readOnlyHint, allowed }) => ({ name, description, digest, readOnlyHint, allowed })) }));
  }

  async update(value: unknown): Promise<McpConnectorView[]> {
    const action = parseAction(value);
    if (action.kind === 'add') {
      const saved = this.list();
      if (saved.length >= MAX_CONNECTORS || saved.some(({ endpoint }) => endpoint === action.draft.endpoint))
        throw new Error('连接器已存在或达到上限');
      const id = randomUUID();
      this.store.put(BUCKET, id, { id, ...action.draft, enabled: false, revision: 1, tools: [] } satisfies Connector);
      return this.list();
    }
    const connector = this.store.get<Connector>(BUCKET, action.id);
    if (!connector) throw new Error('连接器已移除，请刷新设置');
    if (action.kind === 'discover') await this.refresh(connector);
    else if (action.kind === 'remove') {
      this.store.remove(BUCKET, connector.id);
      this.active.get(connector.id)?.abort();
    } else if (action.kind === 'enabled') {
      this.save(connector, { enabled: action.enabled });
      this.active.get(connector.id)?.abort();
    } else if (action.kind === 'allow') {
      const selected = connector.tools.find(({ name, digest }) => name === action.name && digest === action.digest);
      if (!selected || (action.enabled && !selected.readOnlyHint)) throw new Error('工具已变化或未声明只读，请重新核对');
      this.save(connector, { tools: connector.tools.map((tool) => tool === selected ? { ...tool, allowed: action.enabled } : tool) });
      this.active.get(connector.id)?.abort();
    }
    return this.list();
  }

  private save(connector: Connector, patch: Partial<Pick<Connector, 'enabled' | 'tools'>>): void {
    this.store.put(BUCKET, connector.id, { ...connector, ...patch, revision: connector.revision + 1 });
  }

  private async refresh(connector: Connector): Promise<void> {
    if (this.active.has(connector.id) || this.active.size >= 2) throw new Error('已有连接器正在发现，请稍后再试');
    const controller = new AbortController(); this.active.set(connector.id, controller);
    try {
      let found: DiscoveredMcpTool[];
      try { found = await this.lookup(connector.endpoint, controller.signal); }
      catch { throw new Error('无法发现 MCP 工具：请检查公网 HTTPS 地址、服务状态与协议支持'); }
      if (controller.signal.aborted || this.store.get<Connector>(BUCKET, connector.id)?.revision !== connector.revision)
        throw new Error('连接器设置已变化，未保存发现结果');
      const tools = found.map((tool) => {
        const digest = mcpToolDigest(tool);
        return { ...tool, digest, allowed: connector.tools.some((saved) => saved.digest === digest && saved.allowed) };
      });
      this.save(connector, { tools });
    } finally { this.active.delete(connector.id); }
  }
}

export function registerMcpSettingsIpc(store: SqliteStore, onChanged?: () => void): void {
  const authority = new McpSettingsAuthority(store);
  ipcMain.handle('cloudhelm:preview-mcp-config', (_event, text: unknown) => parseMcpConfig(text));
  ipcMain.handle('cloudhelm:list-mcp-connectors', () => authority.list());
  ipcMain.handle('cloudhelm:update-mcp-settings', async (_event, action: unknown) => {
    const result = await authority.update(action);
    onChanged?.();
    return result;
  });
}
