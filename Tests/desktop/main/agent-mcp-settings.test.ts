import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { SqliteStore } from '@cloudhelm/adapters';
import { agentMcpEnabled, registerAgentMcpSettingsIpc, saveAgentMcpEnabled } from '../../../apps/desktop/src/main/agent-mcp-settings.js';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

let store: SqliteStore;
beforeEach(() => { store = new SqliteStore(':memory:'); vi.mocked(ipcMain.handle).mockClear(); });
afterEach(() => store.close());

describe('W4 main-agent direct MCP switch', () => {
  it('defaults off and persists only strict booleans in the settings bucket', () => {
    expect(agentMcpEnabled(store)).toBe(false);
    saveAgentMcpEnabled(store, true);
    expect(agentMcpEnabled(store)).toBe(true);
    saveAgentMcpEnabled(store, false);
    expect(agentMcpEnabled(store)).toBe(false);
    // Non-boolean input coerces to false; the stored shape never carries foreign values.
    saveAgentMcpEnabled(store, 'yes' as unknown as boolean);
    expect(agentMcpEnabled(store)).toBe(false);
    expect(store.get('settings', 'agent-mcp')).toEqual({ enabled: false });
  });

  it('registers both settings channels, answers reads from the store and notifies on change', async () => {
    saveAgentMcpEnabled(store, true);
    const onChanged = vi.fn();
    registerAgentMcpSettingsIpc(store, onChanged);
    const calls = vi.mocked(ipcMain.handle).mock.calls;
    expect(calls.map(([channel]) => channel)).toEqual(['cloudhelm:agent-mcp-settings', 'cloudhelm:save-agent-mcp-settings']);
    const read = calls[0]![1] as (event: unknown) => Promise<boolean>;
    const save = calls[1]![1] as (event: unknown, enabled: unknown) => Promise<void>;
    expect(await read({})).toBe(true);
    expect(onChanged).not.toHaveBeenCalled();
    await save({}, 'on' as unknown as boolean); // IPC 入参不做布尔断言，存储端强制收敛
    expect(agentMcpEnabled(store)).toBe(false);
    expect(onChanged).toHaveBeenCalledOnce();
    await save({}, true);
    expect(agentMcpEnabled(store)).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(2);
  });
});
