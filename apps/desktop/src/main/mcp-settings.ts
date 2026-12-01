import { randomUUID } from 'node:crypto';
import { ipcMain } from 'electron';
import { createMcpFetch, discoverMcpTools, mcpToolDigest, parseMcpConfig,
  type DiscoveredMcpTool, type McpDiscoveryTarget, type SqliteStore } from '@cloudhelm/adapters';
import { validateSubagentMcpServer, type DiagnosticEvent, type SubagentMcpServer } from '@cloudhelm/core';
import type { McpConnectorView, McpHttpConnectorView, McpStdioConnectorView, McpToolView } from '@cloudhelm/contracts';
import { decryptSecret, encryptSecret } from './credential-storage.js';

type Store = Pick<SqliteStore, 'get' | 'put' | 'list' | 'remove'>;
type Tool = DiscoveredMcpTool & { digest: string; allowed: boolean };
interface StoredConnectorBase {
  id: string;
  label: string;
  enabled: boolean;
  revision: number;
  tools: Tool[];
  testedAt?: number;
  testFailed?: boolean;
}
interface StoredStdioConnector extends StoredConnectorBase {
  kind: 'stdio';
  command: string;
  args?: string[];
  envNames?: string[];
  cwd?: string;
}
interface StoredHttpConnector extends StoredConnectorBase {
  kind: 'http';
  url: string;
  headerNames?: string[];
}
type StoredConnector = StoredStdioConnector | StoredHttpConnector;
const BUCKET = 'mcp-connectors';
const MAX_CONNECTORS = 12;
const SECRET_PREFIX = 'mcp-connector:';

/** Encrypted env/header storage behind a narrow port: main keeps the values
 * in the OS secret store; renderer views and logs only ever see names. */
export interface McpSecretsCodec {
  /** Decrypted payload or undefined when no secret is stored. */
  read(id: string): string | undefined;
  write(id: string, value: string): void;
  clear(id: string): void;
}

export function electronMcpSecretsCodec(store: Store): McpSecretsCodec {
  return {
    read: (id) => decryptSecret(store, `${SECRET_PREFIX}${id}`),
    write: (id, value) => store.put('secrets', `${SECRET_PREFIX}${id}`, encryptSecret(value)),
    clear: (id) => store.remove('secrets', `${SECRET_PREFIX}${id}`)
  };
}

async function discover(target: McpDiscoveryTarget, signal: AbortSignal): Promise<DiscoveredMcpTool[]> {
  if (target.kind === 'stdio') {
    return discoverMcpTools(target, async () => { throw new Error('stdio 发现不使用 HTTP 传输'); }, signal);
  }
  return discoverMcpTools(target, await createMcpFetch(target.url, signal, target.headers), signal);
}

type ParsedAction =
  | { kind: 'add'; label: string; raw: Record<string, unknown> }
  | { kind: 'remove' | 'discover'; id: string }
  | { kind: 'enabled'; id: string; enabled: boolean }
  | { kind: 'allow'; id: string; name: string; digest: string; enabled: boolean };

function parseAction(value: unknown): ParsedAction {
  if (!value || typeof value !== 'object') throw new Error('无效的 MCP 设置操作');
  const input = value as Record<string, unknown>;
  if (input.kind === 'add') {
    const draft = input.draft;
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('无效的 MCP 设置操作');
    const label = typeof (draft as Record<string, unknown>).label === 'string' ? ((draft as Record<string, unknown>).label as string).trim() : '';
    if (!label || label.length > 64 || /[\u0000-\u001f\u007f]/u.test(label)) throw new Error('请填写有效的连接器名称');
    if ((draft as Record<string, unknown>).kind !== 'stdio' && (draft as Record<string, unknown>).kind !== 'http')
      throw new Error('无效的 MCP 设置操作');
    return { kind: 'add', label, raw: draft as Record<string, unknown> };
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

/** Legacy flat records ({endpoint}) upgrade in place to the http union shape;
 * malformed records are skipped rather than fatal. */
function normalizeStored(raw: Record<string, unknown>): StoredConnector | undefined {
  if (typeof raw.id !== 'string' || typeof raw.label !== 'string') return undefined;
  const base = { id: raw.id, label: raw.label, enabled: raw.enabled === true,
    revision: typeof raw.revision === 'number' ? raw.revision : 1, tools: Array.isArray(raw.tools) ? raw.tools as Tool[] : [] };
  const test = typeof raw.testedAt === 'number' ? { testedAt: raw.testedAt, testFailed: raw.testFailed === true } : {};
  Object.assign(base, test);
  if (raw.kind === 'stdio' && typeof raw.command === 'string') {
    const connector: StoredStdioConnector = { ...base, kind: 'stdio', command: raw.command };
    if (Array.isArray(raw.args)) connector.args = raw.args as string[];
    if (Array.isArray(raw.envNames)) connector.envNames = raw.envNames as string[];
    if (typeof raw.cwd === 'string' && raw.cwd) connector.cwd = raw.cwd;
    return connector;
  }
  if (raw.kind === 'http' && typeof raw.url === 'string') {
    const connector: StoredHttpConnector = { ...base, kind: 'http', url: raw.url };
    if (Array.isArray(raw.headerNames)) connector.headerNames = raw.headerNames as string[];
    return connector;
  }
  if (typeof raw.endpoint === 'string' && raw.endpoint) return { ...base, kind: 'http', url: raw.endpoint };
  return undefined;
}

function sameTarget(existing: StoredConnector, candidate: SubagentMcpServer): boolean {
  if (existing.kind !== candidate.kind) return false;
  if (existing.kind === 'stdio' && candidate.kind === 'stdio') {
    return existing.command === candidate.command && JSON.stringify(existing.args ?? []) === JSON.stringify(candidate.args ?? []);
  }
  return existing.kind === 'http' && candidate.kind === 'http' && existing.url === candidate.url;
}

function toolView(tool: Tool): McpToolView {
  return { name: tool.name, ...(tool.description ? { description: tool.description } : {}), digest: tool.digest,
    readOnlyHint: tool.readOnlyHint, destructiveHint: tool.destructiveHint, idempotentHint: tool.idempotentHint,
    openWorldHint: tool.openWorldHint, allowed: tool.allowed };
}

/** Desktop-owned settings and discovery. No session or model tool is wired here. */
export class McpSettingsAuthority {
  private readonly active = new Map<string, AbortController>();
  constructor(private readonly store: Store, private readonly lookup = discover,
    private readonly secrets: McpSecretsCodec = electronMcpSecretsCodec(store)) {}

  private loadAll(): StoredConnector[] {
    return this.store.list<Record<string, unknown>>(BUCKET)
      .flatMap((raw) => { const connector = normalizeStored(raw); return connector ? [connector] : []; });
  }

  list(): McpConnectorView[] {
    const available = new Set(this.snapshotServers().map(({ id }) => id));
    return this.loadAll().map((connector) => {
      const availability = available.has(connector.id) ? { availableForConversation: true } : {};
      const tools = connector.tools.map(toolView);
      const test = connector.testedAt === undefined ? {} : { testedAt: connector.testedAt, testFailed: connector.testFailed };
      if (connector.kind === 'stdio') {
        const view: McpStdioConnectorView = { id: connector.id, label: connector.label, kind: 'stdio', command: connector.command,
          ...(connector.args?.length ? { args: [...connector.args] } : {}),
          ...(connector.envNames?.length ? { envNames: [...connector.envNames] } : {}),
          ...(connector.cwd ? { cwd: connector.cwd } : {}), enabled: connector.enabled, tools, ...test, ...availability };
        return view;
      }
      const view: McpHttpConnectorView = { id: connector.id, label: connector.label, kind: 'http', url: connector.url,
        ...(connector.headerNames?.length ? { headerNames: [...connector.headerNames] } : {}),
        enabled: connector.enabled, tools, ...test, ...availability };
      return view;
    });
  }

  /** Enabled connectors as resolved servers (values decrypted) for the
   * subagent resource snapshot; names never leave this process unencrypted. */
  snapshotServers(): SubagentMcpServer[] {
    return this.loadAll().flatMap((connector): SubagentMcpServer[] => {
      const toolApprovals = connector.tools.filter(({ allowed }) => allowed).map(({ name, digest }) => ({ name, digest }));
      if (!connector.enabled || connector.testFailed || !toolApprovals.length) return [];
      if (connector.kind === 'stdio') {
        const env = this.secretValues(connector.id, connector.envNames);
        if (env === undefined && connector.envNames?.length) return [];
        return [{ id: connector.id, label: connector.label, kind: 'stdio', command: connector.command, toolApprovals,
          ...(connector.args?.length ? { args: [...connector.args] } : {}),
          ...(env ? { env } : {}), ...(connector.cwd ? { cwd: connector.cwd } : {}) }];
      }
      const headers = this.secretValues(connector.id, connector.headerNames);
      if (headers === undefined && connector.headerNames?.length) return [];
      return [{ id: connector.id, label: connector.label, kind: 'http', url: connector.url, toolApprovals,
        ...(headers ? { headers } : {}) }];
    });
  }

  async update(value: unknown): Promise<McpConnectorView[]> {
    const action = parseAction(value);
    if (action.kind === 'add') {
      this.add(action.raw, action.label);
      return this.list();
    }
    const connector = this.loadAll().find(({ id }) => id === action.id);
    if (!connector) throw new Error('连接器已移除，请刷新设置');
    if (action.kind === 'discover') await this.refresh(connector);
    else if (action.kind === 'remove') {
      this.store.remove(BUCKET, connector.id);
      this.secrets.clear(connector.id);
      this.active.get(connector.id)?.abort();
    } else if (action.kind === 'enabled') {
      this.save(connector, { enabled: action.enabled });
      this.active.get(connector.id)?.abort();
    } else if (action.kind === 'allow') {
      const selected = connector.tools.find(({ name, digest }) => name === action.name && digest === action.digest);
      if (!selected) throw new Error('工具已变化，请重新核对');
      this.save(connector, { tools: connector.tools.map((tool) => tool === selected ? { ...tool, allowed: action.enabled } : tool) });
      this.active.get(connector.id)?.abort();
    }
    return this.list();
  }

  private add(raw: Record<string, unknown>, label: string): void {
    const all = this.loadAll();
    if (all.length >= MAX_CONNECTORS) throw new Error('连接器已达到上限');
    const id = randomUUID();
    const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : false;
    const empty = (value: unknown): boolean => (!!value && typeof value === 'object' && !Array.isArray(value)
      && !Object.keys(value as Record<string, unknown>).length) || (Array.isArray(value) && !value.length);
    const candidate = raw.kind === 'stdio'
      ? { id, label, kind: 'stdio', command: raw.command,
        ...(raw.args !== undefined && !empty(raw.args) ? { args: raw.args } : {}),
        ...(raw.env !== undefined && !empty(raw.env) ? { env: raw.env } : {}),
        ...(typeof raw.cwd === 'string' && raw.cwd ? { cwd: raw.cwd } : {}) }
      : { id, label, kind: 'http', url: raw.url,
        ...(raw.headers !== undefined && !empty(raw.headers) ? { headers: raw.headers } : {}) };
    const normalized = validateSubagentMcpServer(candidate);
    if (all.some((existing) => sameTarget(existing, normalized))) throw new Error('连接器已存在或达到上限');
    if (normalized.kind === 'stdio') {
      if (normalized.env) this.secrets.write(id, JSON.stringify(normalized.env)); // fail closed before any record exists
      this.store.put(BUCKET, id, { id, label: normalized.label, kind: 'stdio', command: normalized.command,
        ...(normalized.args?.length ? { args: [...normalized.args] } : {}),
        ...(normalized.env ? { envNames: Object.keys(normalized.env) } : {}),
        ...(normalized.cwd ? { cwd: normalized.cwd } : {}), enabled, revision: 1, tools: [] } satisfies StoredStdioConnector);
    } else {
      if (normalized.headers) this.secrets.write(id, JSON.stringify(normalized.headers)); // fail closed before any record exists
      this.store.put(BUCKET, id, { id, label: normalized.label, kind: 'http', url: normalized.url,
        ...(normalized.headers ? { headerNames: Object.keys(normalized.headers) } : {}),
        enabled, revision: 1, tools: [] } satisfies StoredHttpConnector);
    }
  }

  private save(connector: StoredConnector, patch: Partial<Pick<StoredConnector, 'enabled' | 'tools' | 'testedAt' | 'testFailed'>>): void {
    this.store.put(BUCKET, connector.id, { ...connector, ...patch, revision: connector.revision + 1 });
  }

  private secretValues(id: string, names: string[] | undefined): Record<string, string> | undefined {
    if (!names?.length) return undefined;
    try {
      const payload = this.secrets.read(id);
      if (!payload) return undefined;
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      const values: Record<string, string> = {};
      for (const name of names) if (typeof parsed[name] === 'string') values[name] = parsed[name] as string;
      return Object.keys(values).length === names.length ? values : undefined;
    } catch { return undefined; }
  }

  private discoveryTarget(connector: StoredConnector): McpDiscoveryTarget {
    if (connector.kind === 'stdio') {
      const env = this.secretValues(connector.id, connector.envNames);
      if (!env && connector.envNames?.length) throw new Error('无法读取 MCP 凭据');
      return { kind: 'stdio', command: connector.command, ...(connector.args?.length ? { args: [...connector.args] } : {}),
        ...(env ? { env } : {}), ...(connector.cwd ? { cwd: connector.cwd } : {}) };
    }
    const headers = this.secretValues(connector.id, connector.headerNames);
    if (!headers && connector.headerNames?.length) throw new Error('无法读取 MCP 凭据');
    return { kind: 'http', url: connector.url, ...(headers ? { headers } : {}) };
  }

  private async refresh(connector: StoredConnector): Promise<void> {
    if (this.active.has(connector.id) || this.active.size >= 2) throw new Error('已有连接器正在发现，请稍后再试');
    const controller = new AbortController(); this.active.set(connector.id, controller);
    try {
      let found: DiscoveredMcpTool[];
      const current = () => !controller.signal.aborted
        && this.loadAll().find(({ id }) => id === connector.id)?.revision === connector.revision;
      try { found = await this.lookup(this.discoveryTarget(connector), controller.signal); }
      catch {
        if (current()) this.save(connector, { testedAt: Date.now(), testFailed: true });
        throw new Error('无法发现 MCP 工具：请检查命令或地址、服务状态与协议支持');
      }
      if (!current())
        throw new Error('连接器设置已变化，未保存发现结果');
      const tools = found.map((tool) => {
        const digest = mcpToolDigest(tool);
        return { ...tool, digest, allowed: connector.tools.some((saved) => saved.digest === digest && saved.allowed) };
      });
      this.save(connector, { tools, testedAt: Date.now(), testFailed: false });
    } finally { this.active.delete(connector.id); }
  }
}

export function validateMcpSelection(raw: unknown, available: readonly { id: string }[]): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_CONNECTORS || new Set(raw).size !== raw.length
    || raw.some((id) => typeof id !== 'string' || !available.some((connector) => connector.id === id))) {
    throw new Error('选中的 MCP 不再可用，请重新选择');
  }
  return [...raw] as string[];
}

export function registerMcpSettingsIpc(store: SqliteStore, onChanged?: () => void, diagnostic?: (event: DiagnosticEvent) => void): void {
  const authority = new McpSettingsAuthority(store);
  ipcMain.handle('cloudhelm:preview-mcp-config', (_event, text: unknown) => parseMcpConfig(text));
  ipcMain.handle('cloudhelm:list-mcp-connectors', () => authority.list());
  ipcMain.handle('cloudhelm:update-mcp-settings', async (_event, action: unknown) => {
    const discovery = (action as { kind?: unknown } | null)?.kind === 'discover';
    const start = performance.now();
    const trace = (level: 'info' | 'error', status: 'finished' | 'failed') => {
      if (discovery) diagnostic?.({ event: 'mcp.discovery', level, status, durationMs: Math.round(performance.now() - start) });
    };
    try { const result = await authority.update(action); trace('info', 'finished'); return result; }
    catch (error) { trace('error', 'failed'); throw error; }
    finally { onChanged?.(); }
  });
}
