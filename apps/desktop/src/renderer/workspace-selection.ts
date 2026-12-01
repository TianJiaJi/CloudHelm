import type { AppSnapshot } from '@cloudhelm/contracts';
import type { WorkspaceTab } from './store.js';

type TerminalWorkspaceTab = Extract<WorkspaceTab, { kind: 'terminal' }>;

/** Tabs of the workspace page strip: everything but terminals. */
export type WorkspacePageTab = Exclude<WorkspaceTab, TerminalWorkspaceTab>;

/** Pages docked into the auxiliary area (agent layout) or the middle page slot
 * (SSH layout): files, report, subagent monitor, side chat. File editors keep
 * their own editor slot. */
export type DockedPageTab = Extract<WorkspaceTab, { kind: 'files' | 'report' | 'subagents' | 'side-chat' }>;

export function drawerTab(tabs: WorkspaceTab[], activeTabId: string | null): TerminalWorkspaceTab | undefined {
  const terminals = tabs.filter((tab): tab is TerminalWorkspaceTab => tab.kind === 'terminal');
  return terminals.find((tab) => tab.id === activeTabId) ?? terminals.at(-1);
}

export function isWorkspacePageTab(tab: WorkspaceTab): tab is WorkspacePageTab {
  return tab.kind !== 'terminal';
}

export function isDockedPageTab(tab: WorkspaceTab): tab is DockedPageTab {
  return tab.kind === 'files' || tab.kind === 'report' || tab.kind === 'subagents' || tab.kind === 'side-chat';
}

export function workspaceTabLabel(tab: WorkspacePageTab, snapshot: AppSnapshot | null, hostLabel: (hostId: string) => string): string {
  if (tab.kind === 'file-editor') return tab.file.path.split('/').at(-1) ?? tab.file.path;
  if (tab.kind === 'files') return `${hostLabel(tab.hostId)} · 文件`;
  if (tab.kind === 'subagents') return '子代理运行';
  if (tab.kind === 'side-chat') return `旁路 · ${tab.conversationId
    ? snapshot?.conversations.find((item) => item.id === tab.conversationId)?.goal ?? '对话' : '新旁路对话'}`;
  return 'AI 对话详情';
}
