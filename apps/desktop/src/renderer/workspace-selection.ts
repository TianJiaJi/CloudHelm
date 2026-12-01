import type { AppSnapshot } from '@cloudhelm/contracts';
import type { WorkspacePageTab, WorkspaceTab } from './store.js';

type TerminalWorkspaceTab = Extract<WorkspaceTab, { kind: 'terminal' }>;

export function drawerTab(tabs: WorkspaceTab[], activeTabId: string | null): TerminalWorkspaceTab | undefined {
  const terminals = tabs.filter((tab): tab is TerminalWorkspaceTab => tab.kind === 'terminal');
  return terminals.find((tab) => tab.id === activeTabId) ?? terminals.at(-1);
}

export function workspaceTabLabel(tab: WorkspacePageTab, snapshot: AppSnapshot | null, hostLabel: (hostId: string) => string): string {
  if (tab.kind === 'file-editor') return tab.file.path.split('/').at(-1) ?? tab.file.path;
  if (tab.kind === 'files') return `${hostLabel(tab.hostId)} · 文件`;
  if (tab.kind === 'subagents') return '子代理运行';
  if (tab.kind === 'side-chat') return `旁路 · ${tab.conversationId
    ? snapshot?.conversations.find((item) => item.id === tab.conversationId)?.goal ?? '对话' : '新旁路对话'}`;
  return 'AI 对话详情';
}
