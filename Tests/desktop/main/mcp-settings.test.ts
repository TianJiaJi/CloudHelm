import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore, type DiscoveredMcpTool } from '@cloudhelm/adapters';
import { McpSettingsAuthority } from '../../../apps/desktop/src/main/mcp-settings.js';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
const draft = { label: 'Docs', endpoint: 'https://docs.example.com/mcp' };
const search: DiscoveredMcpTool = { name: 'search', readOnlyHint: true, inputSchema: { type: 'object' } };
let store: SqliteStore;
beforeEach(() => { store = new SqliteStore(':memory:'); });
afterEach(() => store.close());

describe('MCP settings authority', () => {
  it('saves locally without connection and only connects on explicit discovery', async () => {
    const lookup = vi.fn(async () => [search]);
    const authority = new McpSettingsAuthority(store, lookup);
    const [connector] = await authority.update({ kind: 'add', draft });
    expect(connector).toMatchObject({ enabled: false, tools: [] });
    expect(lookup).not.toHaveBeenCalled();
    const id = connector!.id;
    await authority.update({ kind: 'enabled', id, enabled: true });
    expect(lookup).not.toHaveBeenCalled();
    const [fresh] = await authority.update({ kind: 'discover', id });
    expect(lookup).toHaveBeenCalledOnce();
    expect(fresh!.tools[0]).toMatchObject({ name: 'search', allowed: false });
    expect(fresh!.tools[0]).not.toHaveProperty('inputSchema');
  });

  it('binds the allowlist to the specific tool declaration and revokes on schema change', async () => {
    const lookup = vi.fn(async () => [search]);
    const authority = new McpSettingsAuthority(store, lookup);
    const [{ id } = { id: '' }] = await authority.update({ kind: 'add', draft });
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

  it('does not store results from a session removed while discovering', async () => {
    let finish!: (tools: DiscoveredMcpTool[]) => void;
    const lookup = vi.fn((_endpoint, _signal: AbortSignal) => new Promise<DiscoveredMcpTool[]>((resolve) => { finish = resolve; }));
    const authority = new McpSettingsAuthority(store, lookup);
    const [{ id } = { id: '' }] = await authority.update({ kind: 'add', draft });
    const pending = authority.update({ kind: 'discover', id });
    await authority.update({ kind: 'remove', id });
    expect(lookup.mock.calls[0]?.[1].aborted).toBe(true);
    finish([search]);
    await expect(pending).rejects.toThrow('设置已变化');
    expect(authority.list()).toEqual([]);
  });
});
