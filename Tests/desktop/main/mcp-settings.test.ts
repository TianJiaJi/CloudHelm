import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore, type DiscoveredMcpTool, type McpDiscoveryTarget } from '@cloudhelm/adapters';
import { electronMcpSecretsCodec, McpSettingsAuthority, validateMcpSelection, type McpSecretsCodec } from '../../../apps/desktop/src/main/mcp-settings.js';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
const httpDraft = { label: 'Docs', kind: 'http', url: 'https://docs.example.com/mcp' } as const;
const stdioDraft = { label: 'Runner', kind: 'stdio', command: 'npx', args: ['-y', 'docs-mcp'], env: { TOKEN: 'secret-value' }, cwd: 'C:\\tmp' };
const search: DiscoveredMcpTool = { name: 'search', description: 'Search references', inputSchema: { type: 'object' },
  readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const mutate: DiscoveredMcpTool = { name: 'mutate', description: 'Apply a change', inputSchema: { type: 'object' },
  readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
let store: SqliteStore;
beforeEach(() => { store = new SqliteStore(':memory:'); });
afterEach(() => store.close());

function memoryCodec(): { codec: McpSecretsCodec; values: Map<string, string> } {
  const values = new Map<string, string>();
  return { values, codec: { read: (id) => values.get(id), write: (id, value) => { values.set(id, value); }, clear: (id) => { values.delete(id); } } };
}

describe('MCP settings authority', () => {
  it('saves locally without connection and only connects on explicit discovery', async () => {
    const lookup = vi.fn(async (_target: McpDiscoveryTarget, _signal: AbortSignal) => [search]);
    const authority = new McpSettingsAuthority(store, lookup);
    const [connector] = await authority.update({ kind: 'add', draft: httpDraft });
    expect(connector).toMatchObject({ kind: 'http', url: 'https://docs.example.com/mcp', enabled: false, tools: [] });
    expect(lookup).not.toHaveBeenCalled();
    await authority.update({ kind: 'enabled', id: connector!.id, enabled: true });
    expect(lookup).not.toHaveBeenCalled();
    const [fresh] = await authority.update({ kind: 'discover', id: connector!.id });
    expect(lookup).toHaveBeenCalledOnce();
    expect(lookup.mock.calls[0]![0]).toEqual({ kind: 'http', url: 'https://docs.example.com/mcp' });
    expect(fresh!.tools[0]).toMatchObject({ name: 'search', allowed: false, readOnlyHint: true, openWorldHint: true });
    expect(fresh!.tools[0]).not.toHaveProperty('inputSchema');
  });

  it('keeps env and header values out of the store and views, decrypting them only for discovery and snapshots', async () => {
    const { codec, values } = memoryCodec();
    const lookup = vi.fn(async (_target: McpDiscoveryTarget, _signal: AbortSignal) => [search]);
    const authority = new McpSettingsAuthority(store, lookup, codec);
    const [runner] = await authority.update({ kind: 'add', draft: stdioDraft });
    expect(runner).toMatchObject({ kind: 'stdio', command: 'npx', args: ['-y', 'docs-mcp'], envNames: ['TOKEN'], cwd: 'C:\\tmp' });
    expect(runner).not.toHaveProperty('env'); // values never reach views
    expect(JSON.stringify(store.get('mcp-connectors', runner!.id))).not.toContain('secret-value');
    expect(JSON.parse(values.get(runner!.id) ?? '{}')).toEqual({ TOKEN: 'secret-value' });
    await authority.update({ kind: 'enabled', id: runner!.id, enabled: true });
    expect(authority.snapshotServers()).toEqual([]);
    const [tested] = await authority.update({ kind: 'discover', id: runner!.id });
    const { name, digest } = tested!.tools[0]!;
    await authority.update({ kind: 'allow', id: runner!.id, name, digest, enabled: true });
    expect(authority.snapshotServers()).toEqual([{ id: runner!.id, label: 'Runner', kind: 'stdio', command: 'npx',
      args: ['-y', 'docs-mcp'], env: { TOKEN: 'secret-value' }, cwd: 'C:\\tmp', toolApprovals: [{ name, digest }] }]);
    expect(lookup.mock.calls[0]![0]).toEqual({ kind: 'stdio', command: 'npx', args: ['-y', 'docs-mcp'],
      env: { TOKEN: 'secret-value' }, cwd: 'C:\\tmp' });
    const web = (await authority.update({ kind: 'add', draft: { label: 'Web', kind: 'http',
      url: 'http://localhost:3333/mcp', headers: { 'X-Api-Key': 'header-secret' } } }))
      .find((connector) => connector.label === 'Web')!;
    expect(web).toMatchObject({ kind: 'http', url: 'http://localhost:3333/mcp', headerNames: ['X-Api-Key'] });
    expect(web).not.toHaveProperty('headers');
    expect(JSON.stringify(store.get('mcp-connectors', web.id))).not.toContain('header-secret');
    await authority.update({ kind: 'enabled', id: web!.id, enabled: true });
    const discoveredWeb = (await authority.update({ kind: 'discover', id: web.id })).find(({ id }) => id === web.id)!;
    await authority.update({ kind: 'allow', id: web.id, name, digest: discoveredWeb.tools[0]!.digest, enabled: true });
    expect(authority.snapshotServers()).toContainEqual({ id: web.id, label: 'Web', kind: 'http',
      url: 'http://localhost:3333/mcp', headers: { 'X-Api-Key': 'header-secret' }, toolApprovals: [{ name, digest }] });
    await authority.update({ kind: 'remove', id: runner!.id });
    expect(values.has(runner!.id)).toBe(false); // secrets cleared with the connector
    expect(store.get('mcp-connectors', runner!.id)).toBeUndefined();
  });

  it('binds the allowlist to the specific tool declaration and revokes on schema change', async () => {
    const lookup = vi.fn(async () => [search]);
    const authority = new McpSettingsAuthority(store, lookup);
    const [{ id } = { id: '' }] = await authority.update({ kind: 'add', draft: httpDraft });
    let [connector] = await authority.update({ kind: 'discover', id });
    const allow = { kind: 'allow', id, name: 'search', digest: connector!.tools[0]!.digest, enabled: true };
    await authority.update(allow);
    [connector] = await authority.update({ kind: 'discover', id });
    expect(connector!.tools[0]!.allowed).toBe(true);
    lookup.mockResolvedValue([{ ...search, inputSchema: { type: 'object', additionalProperties: false } }]);
    [connector] = await authority.update({ kind: 'discover', id });
    expect(connector!.tools[0]!.allowed).toBe(false);
    await expect(authority.update(allow)).rejects.toThrow('工具已变化');
  });

  it('surfaces tool annotations and keeps explicit reviews of non-readonly tools', async () => {
    const lookup = vi.fn(async (_target: McpDiscoveryTarget, _signal: AbortSignal) => [mutate]);
    const authority = new McpSettingsAuthority(store, lookup);
    const [{ id } = { id: '' }] = await authority.update({ kind: 'add', draft: httpDraft });
    let [connector] = await authority.update({ kind: 'discover', id });
    expect(connector!.tools[0]).toMatchObject({ destructiveHint: true, readOnlyHint: false, allowed: false });
    await authority.update({ kind: 'allow', id, name: 'mutate', digest: connector!.tools[0]!.digest, enabled: true });
    [connector] = await authority.update({ kind: 'discover', id });
    expect(connector!.tools[0]!.allowed).toBe(true); // re-discovery keeps the reviewed allow
  });

  it('does not store results from a connector removed while discovering', async () => {
    let finish!: (tools: DiscoveredMcpTool[]) => void;
    const lookup = vi.fn(async (_target: McpDiscoveryTarget, _signal: AbortSignal) =>
      new Promise<DiscoveredMcpTool[]>((resolve) => { finish = resolve; }));
    const authority = new McpSettingsAuthority(store, lookup);
    const [{ id } = { id: '' }] = await authority.update({ kind: 'add', draft: httpDraft });
    const pending = authority.update({ kind: 'discover', id });
    await authority.update({ kind: 'remove', id });
    expect(lookup.mock.calls[0]![1].aborted).toBe(true);
    finish([search]);
    await expect(pending).rejects.toThrow('连接器设置已变化');
    expect(authority.list()).toEqual([]);
  });

  it('only accepts ready connectors for manual selection and excludes a failed retest', async () => {
    const lookup = vi.fn(async () => [search]);
    const authority = new McpSettingsAuthority(store, lookup);
    const [connector] = await authority.update({ kind: 'add', draft: { ...httpDraft, enabled: true } });
    const id = connector!.id;
    expect(() => validateMcpSelection([id], authority.snapshotServers())).toThrow('不再可用');
    expect(validateMcpSelection([], authority.snapshotServers())).toEqual([]);
    const [tested] = await authority.update({ kind: 'discover', id });
    await authority.update({ kind: 'allow', id, name: 'search', digest: tested!.tools[0]!.digest, enabled: true });
    expect(authority.list()[0]).toMatchObject({ availableForConversation: true });
    expect(validateMcpSelection([id], authority.snapshotServers())).toEqual([id]);
    expect(() => validateMcpSelection([id, id], authority.snapshotServers())).toThrow('不再可用');
    lookup.mockRejectedValueOnce(new Error('unreachable'));
    await expect(authority.update({ kind: 'discover', id })).rejects.toThrow('无法发现');
    expect(authority.list()[0]).toMatchObject({ testFailed: true });
    expect(authority.snapshotServers()).toEqual([]);
  });

  it('validates drafts before storing anything', async () => {
    const authority = new McpSettingsAuthority(store, async () => []);
    await expect(authority.update({ kind: 'add', draft: { label: '', kind: 'http', url: 'https://x.example.com/mcp' } }))
      .rejects.toThrow('请填写有效的连接器名称');
    await expect(authority.update({ kind: 'add', draft: { label: 'X', kind: 'http', url: 'http://docs.example.com/mcp' } }))
      .rejects.toThrow('HTTP MCP 服务器仅允许回环地址');
    await expect(authority.update({ kind: 'add', draft: { label: 'X', kind: 'stdio', command: 'bad\u0001cmd' } }))
      .rejects.toThrow('MCP command 无效');
    await expect(authority.update({ kind: 'enabled', id: 'not-a-uuid', enabled: true })).rejects.toThrow('无效的 MCP 连接器');
    await expect(authority.update({ kind: 'discover', id: '01234567-89ab-cdef-0123-456789abcdef' }))
      .rejects.toThrow('连接器已移除，请刷新设置');
    expect(authority.list()).toEqual([]);
  });

  it('deduplicates identical targets and enforces the connector cap', async () => {
    const authority = new McpSettingsAuthority(store, async () => []);
    await authority.update({ kind: 'add', draft: httpDraft });
    await expect(authority.update({ kind: 'add', draft: { ...httpDraft, label: 'Same' } }))
      .rejects.toThrow('连接器已存在或达到上限');
    await authority.update({ kind: 'add', draft: { label: 'Runner', kind: 'stdio', command: 'npx', args: ['-y', 'docs-mcp'] } });
    await expect(authority.update({ kind: 'add', draft: { label: 'Runner 2', kind: 'stdio', command: 'npx', args: ['-y', 'docs-mcp'] } }))
      .rejects.toThrow('连接器已存在或达到上限');
    await authority.update({ kind: 'add', draft: { label: 'Other', kind: 'stdio', command: 'npx', args: ['-y', 'other'] } });
    for (let index = 3; index < 12; index++) {
      await authority.update({ kind: 'add', draft: { label: `Svc ${index}`, kind: 'http', url: `https://svc${index}.example.com/mcp` } });
    }
    await expect(authority.update({ kind: 'add', draft: { label: 'Too Many', kind: 'http', url: 'https://toomany.example.com/mcp' } }))
      .rejects.toThrow('连接器已达到上限');
  });

  it('upgrades legacy endpoint records in place and skips malformed ones', () => {
    const legacyId = '01234567-89ab-cdef-0123-456789abcdef';
    store.put('mcp-connectors', legacyId, { id: legacyId, label: 'Legacy', endpoint: 'https://old.example.com/mcp',
      enabled: true, revision: 3, tools: [] });
    store.put('mcp-connectors', 'broken', { id: 'broken' }); // no label: skipped, not fatal
    const authority = new McpSettingsAuthority(store, async () => []);
    expect(authority.list()).toEqual([{ id: legacyId, label: 'Legacy', kind: 'http', url: 'https://old.example.com/mcp',
      enabled: true, tools: [] }]);
    expect(authority.snapshotServers()).toEqual([]);
  });

  it('does not load connectors without their configured credentials', () => {
    const id = '01234567-89ab-cdef-0123-456789abcdef';
    store.put('mcp-connectors', id, { id, label: 'Runner', kind: 'stdio', command: 'npx', envNames: ['TOKEN'],
      enabled: true, revision: 1, tools: [{ ...search, allowed: true, digest: 'a'.repeat(64) }] });
    store.put('secrets', `mcp-connector:${id}`, 'opaque-ciphertext');
    const authority = new McpSettingsAuthority(store, async () => []);
    expect(authority.snapshotServers()).toEqual([]);
  });
});

describe('electron secrets codec', () => {
  it('fails closed when OS encryption is unavailable', () => {
    const codec = electronMcpSecretsCodec(store);
    expect(codec.read('01234567-89ab-cdef-0123-456789abcdef')).toBeUndefined(); // nothing stored: no decryption attempt
    expect(() => codec.write('01234567-89ab-cdef-0123-456789abcdef', 'x')).toThrow('OS credential encryption is unavailable');
  });

  it('rejects drafts carrying secrets when encryption is unavailable', async () => {
    const authority = new McpSettingsAuthority(store); // default codec, safeStorage missing under mock
    await expect(authority.update({ kind: 'add', draft: { label: 'Runner', kind: 'stdio', command: 'npx', env: { X: '1' } } }))
      .rejects.toThrow('OS credential encryption is unavailable');
    expect(authority.list()).toEqual([]);
  });
});
