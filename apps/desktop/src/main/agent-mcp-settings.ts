import { ipcMain } from 'electron';
import type { SqliteStore } from '@cloudhelm/adapters';

/** W4: main-agent direct MCP switch — local settings-bucket state, off by
 * default. MCP reaches the model through subagents until the user opts in;
 * a change rides the next update-subagent-resources push, so only newly
 * created conversations pick it up. */
export function agentMcpEnabled(store: SqliteStore): boolean {
  return store.get<{ enabled?: unknown }>('settings', 'agent-mcp')?.enabled === true;
}

export function saveAgentMcpEnabled(store: SqliteStore, enabled: boolean): void {
  store.put('settings', 'agent-mcp', { enabled: enabled === true });
}

export function registerAgentMcpSettingsIpc(store: SqliteStore, onChanged?: () => void): void {
  ipcMain.handle('cloudhelm:agent-mcp-settings', () => agentMcpEnabled(store));
  ipcMain.handle('cloudhelm:save-agent-mcp-settings', (_event, enabled: unknown) => {
    saveAgentMcpEnabled(store, enabled === true);
    onChanged?.();
  });
}
