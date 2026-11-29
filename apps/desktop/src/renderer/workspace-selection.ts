import type { WorkspaceTab } from './store.js';

type TerminalWorkspaceTab = Extract<WorkspaceTab, { kind: 'terminal' }>;

export function drawerTab(tabs: WorkspaceTab[], activeTabId: string | null): TerminalWorkspaceTab | undefined {
  const terminals = tabs.filter((tab): tab is TerminalWorkspaceTab => tab.kind === 'terminal');
  return terminals.find((tab) => tab.id === activeTabId) ?? terminals.at(-1);
}
