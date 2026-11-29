import { create } from 'zustand';
import { forgetConversationDrafts } from './reference-drafts.js';
import type { AppEvent, AppSnapshot, ManualFileView, ModelChoice, TaskView, TerminalViewState } from '@cloudhelm/contracts';

export interface TerminalTab extends TerminalViewState { buffer: string; offset: number }
export type WorkspaceTab = { id: string; kind: 'terminal'; terminalId: string; hostId: string }
  | { id: string; kind: 'files'; hostId: string }
  | { id: string; kind: 'file-editor'; hostId: string; file: ManualFileView; dirty: boolean; saving: boolean }
  | { id: string; kind: 'report'; conversationId: string; hostId: string | null };

interface UiState {
  snapshot: AppSnapshot | null;
  terminals: Record<string, TerminalTab>;
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  fileRevisions: Record<string, number>;
  activeHostId: string | null;
  selectedConversationId: string | null;
  conversationSelection: Record<string, string | null>;
  currentRequests: Record<string, { model: ModelChoice; request: number; createdAt: number }>;
  agentPanelOpen: boolean;
  agentPanelWidth: number;
  settingsOpen: boolean;
  settingsSection?: 'skills' | 'mcp';
  layoutMode: 'ssh' | 'agent';
  drawerOpen: boolean;
  drawerHeight: number;
  auxPanelWidth: number;
  setSnapshot(snapshot: AppSnapshot): void;
  applyEvent(event: AppEvent): void;
  openTerminal(id: string): void;
  openFiles(hostId: string): void;
  openFileEditor(hostId: string, file: ManualFileView): void;
  setFileEditorStatus(id: string, change: Partial<{ dirty: boolean; saving: boolean }>): void;
  refreshFiles(hostId: string): void;
  openReport(conversationId: string): void;
  selectTab(id: string): void;
  closeTab(id: string): void;
  selectConversation(id: string): void;
  newConversation(hostId: string | null): void;
  setSettingsOpen(open: boolean, section?: 'skills' | 'mcp'): void;
  toggleAgentPanel(): void;
  setAgentPanelWidth(width: number): void;
  setLayoutMode(mode: 'ssh' | 'agent'): void;
  toggleDrawer(): void;
  setDrawerHeight(height: number): void;
  setAuxPanelWidth(width: number): void;
}

const hostKey = (hostId: string | null): string => hostId ?? 'local-chat';
function conversationFor(state: UiState, hostId: string | null): string | null {
  const remembered = state.conversationSelection[hostKey(hostId)];
  if (remembered === null) return null;
  const conversations = state.snapshot?.conversations ?? [];
  if (remembered && conversations.some((item) => item.id === remembered)) return remembered;
  return conversations.filter((item) => hostId ? item.hostIds.length === 1 && item.hostIds[0] === hostId : !item.hostIds.length)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id ?? null;
}

function tabSelection(state: UiState, tab: WorkspaceTab | undefined): Partial<UiState> {
  const hostId = tab?.hostId ?? null;
  const explicitConversation = tab?.kind === 'report' ? tab.conversationId
    : tab?.kind === 'terminal' ? state.terminals[tab.terminalId]?.taskId : undefined;
  return { activeTabId: tab?.id ?? null, activeHostId: hostId,
    selectedConversationId: explicitConversation ?? conversationFor(state, hostId), settingsOpen: false,
    ...(explicitConversation ? { conversationSelection: { ...state.conversationSelection, [hostKey(hostId)]: explicitConversation } } : {}) };
}

function closeTab(state: UiState, id: string): Partial<UiState> {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  const closed = state.tabs[index];
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  const next = (closed?.kind === 'file-editor' ? tabs.find((tab) => tab.kind === 'files' && tab.hostId === closed.hostId) : undefined)
    ?? tabs[Math.min(index, tabs.length - 1)];
  return { tabs, ...(state.activeTabId === id ? tabSelection(state, next) : {}), settingsOpen: state.settingsOpen };
}

function projectSnapshot(state: UiState, snapshot: AppSnapshot): Partial<UiState> {
  const live = new Set(snapshot.conversations.map((task) => task.id));
  forgetConversationDrafts((state.snapshot?.conversations ?? []).filter((task) => !live.has(task.id)).map((task) => task.id));
  const terminals: Record<string, TerminalTab> = {};
  for (const terminal of snapshot.terminals ?? Object.values(state.terminals)) {
    if (terminal.state !== 'closed') terminals[terminal.id] = { ...terminal, buffer: state.terminals[terminal.id]?.buffer ?? '', offset: state.terminals[terminal.id]?.offset ?? 0 };
  }
  // Terminal tabs follow their session; report tabs follow their conversation.
  const tabs = state.tabs.filter((tab) => tab.kind === 'terminal' ? !!terminals[tab.terminalId]
    : tab.kind !== 'report' || !!snapshot.conversations.find((item) => item.id === tab.conversationId));
  const next = { ...state, snapshot, terminals, tabs };
  const selection = state.activeTabId && !tabs.some((tab) => tab.id === state.activeTabId)
    ? tabSelection(next, tabs.at(-1)) : { selectedConversationId: conversationFor(next, state.activeHostId) };
  return { snapshot, terminals, tabs, ...selection, settingsOpen: state.settingsOpen };
}

function updateConversation(state: UiState, id: string, change: Partial<TaskView>): Partial<UiState> {
  if (!state.snapshot) return {};
  return { snapshot: { ...state.snapshot, conversations: state.snapshot.conversations.map((item) => item.id === id ? { ...item, ...change } : item) } };
}

export const useUi = create<UiState>((set) => ({
  snapshot: null, terminals: {}, tabs: [], activeTabId: null, activeHostId: null, selectedConversationId: null,
  conversationSelection: {}, currentRequests: {}, fileRevisions: {}, agentPanelOpen: true, agentPanelWidth: 400, settingsOpen: false,
  // The preload resolved the persisted layout before first paint; mirror it.
  layoutMode: typeof document !== 'undefined' && document.documentElement.dataset.layout === 'agent' ? 'agent' : 'ssh',
  drawerOpen: false, drawerHeight: 260, auxPanelWidth: 440,
  setSnapshot: (snapshot) => set((state) => projectSnapshot(state, snapshot)),
  applyEvent: (event) => set((state) => {
    if (event.type === 'snapshot') return projectSnapshot(state, event.value);
    if (event.type === 'terminal-replaced') {
      const previous = state.terminals[event.previousTerminalId];
      const replacement = state.terminals[event.terminalId];
      if (!previous || !replacement || !previous.taskId || previous.taskId !== replacement.taskId || previous.hostId !== replacement.hostId) return {};
      const terminals = { ...state.terminals, [previous.id]: { ...previous, replacementTerminalId: replacement.id } };
      const tab: WorkspaceTab = { id: replacement.id, kind: 'terminal', terminalId: replacement.id, hostId: replacement.hostId };
      const follow = state.activeTabId === previous.id && !state.settingsOpen;
      const tabs = state.tabs.some((item) => item.id === previous.id) && !state.tabs.some((item) => item.id === replacement.id)
        ? [...state.tabs, tab] : state.tabs;
      return { terminals, tabs, ...(follow ? tabSelection({ ...state, terminals, tabs }, tab) : {}) };
    }
    if (event.type === 'terminal-cwd') {
      const terminal = state.terminals[event.terminalId];
      if (!terminal || terminal.state !== 'human' || terminal.taskId) return {};
      return { terminals: { ...state.terminals, [terminal.id]: { ...terminal, cwd: event.directory, cwdUpdatedAt: event.updatedAt } } };
    }
    if (event.type === 'terminal-data') {
      const tab = state.terminals[event.terminalId];
      if (!tab) return {};
      // xterm's LF preserves the cursor column. Only pipe output needs a display CR,
      // and a CRLF split between events must not get a second one. Keep PTY bytes intact.
      const start = event.data.startsWith('\n') && tab.buffer.endsWith('\r') ? 1 : 0;
      const data = event.mode === 'pipe'
        ? event.data.slice(0, start) + event.data.slice(start).replace(/(?<!\r)\n/gu, '\r\n') : event.data;
      const joined = tab.buffer + data;
      const dropped = Math.max(0, joined.length - 100_000);
      return { terminals: { ...state.terminals, [tab.id]: { ...tab, buffer: joined.slice(dropped), offset: tab.offset + dropped } } };
    }
    if (event.type === 'terminal-state') {
      if (event.state === 'closed') {
        const terminals = { ...state.terminals };
        delete terminals[event.terminalId];
        return { ...closeTab(state, event.terminalId), terminals };
      }
      const previous = state.terminals[event.terminalId];
      const terminal: TerminalTab = { ...previous, id: event.terminalId, hostId: event.hostId, taskId: event.taskId,
        state: event.state, buffer: previous?.buffer ?? '', offset: previous?.offset ?? 0 };
      return { terminals: { ...state.terminals, [terminal.id]: terminal } };
    }
    if (event.type === 'clarification' && state.snapshot) return { snapshot: { ...state.snapshot, clarifications: [...(state.snapshot.clarifications ?? []).filter((request) => request.id !== event.value.id), event.value] } };
    if (event.type === 'model-request') return { currentRequests: { ...state.currentRequests, [event.taskId]: { model: event.model, request: event.request, createdAt: event.createdAt } } };
    if (event.type === 'reasoning-progress' && state.snapshot) {
      const reasoningProgress = { ...state.snapshot.reasoningProgress };
      if (event.value) reasoningProgress[event.taskId] = event.value;
      else delete reasoningProgress[event.taskId];
      return { snapshot: { ...state.snapshot, reasoningProgress } };
    }
    if (event.type === 'text-progress' && state.snapshot) {
      const textProgress = { ...state.snapshot.textProgress };
      if (event.value) textProgress[event.taskId] = event.value;
      else delete textProgress[event.taskId];
      return { snapshot: { ...state.snapshot, textProgress } };
    }
    if (event.type === 'context-usage' && state.snapshot)
      return { snapshot: { ...state.snapshot, contextUsage: { ...state.snapshot.contextUsage, [event.taskId]: event.value } } };
    if (event.type === 'work-progress') return updateConversation(state, event.taskId, { plan: event.plan });
    if (event.type === 'work-report') return updateConversation(state, event.taskId, { report: event.report });
    if (event.type === 'verification-state') return updateConversation(state, event.taskId, { verificationState: event.value });
    if (event.type === 'verification-round') return updateConversation(state, event.taskId, { verificationRound: event.value });
    if (event.type === 'task-message' && state.snapshot) {
      // Mirrors the authoritative main-process merge: same entry updates in place, new entries append once.
      const messages = [...state.snapshot.messages];
      const index = event.entryId ? messages.findIndex((message) => message.taskId === event.taskId && message.entryId === event.entryId) : -1;
      if (index >= 0) messages[index] = { ...messages[index]!, ...event };
      else if (messages.some((message) => message.taskId === event.taskId && message.createdAt === event.createdAt && message.role === event.role && message.text === event.text)) return {};
      else messages.push(event);
      const progress = state.snapshot.textProgress?.[event.taskId];
      if (progress && (progress.id === event.streamId || event.role === 'user' && progress.status === 'interrupted')) {
        const textProgress = { ...state.snapshot.textProgress };
        delete textProgress[event.taskId];
        return { snapshot: { ...state.snapshot, messages, textProgress } };
      }
      return { snapshot: { ...state.snapshot, messages } };
    }
    return {};
  }),
  openTerminal: (id) => set((state) => {
    const terminal = state.terminals[id];
    if (!terminal) return {};
    const tab: WorkspaceTab = { id, kind: 'terminal', terminalId: id, hostId: terminal.hostId };
    return { tabs: state.tabs.some((item) => item.id === id) ? state.tabs : [...state.tabs, tab], ...tabSelection(state, tab) };
  }),
  openFiles: (hostId) => set((state) => {
    const tab: WorkspaceTab = { id: `files:${hostId}`, kind: 'files', hostId };
    return { tabs: state.tabs.some((item) => item.id === tab.id) ? state.tabs : [...state.tabs, tab], ...tabSelection(state, tab) };
  }),
  openFileEditor: (hostId, file) => set((state) => {
    const existing = state.tabs.find((item) => item.kind === 'file-editor' && item.hostId === hostId && item.file.path === file.path);
    if (existing) {
      void window.cloudhelm.closeManualFile(file.id).catch(() => {});
      return tabSelection(state, existing);
    }
    const tab: WorkspaceTab = { id: `editor:${file.id}`, kind: 'file-editor', hostId, file, dirty: false, saving: false };
    return { tabs: [...state.tabs, tab], ...tabSelection(state, tab) };
  }),
  setFileEditorStatus: (id, change) => set((state) => ({ tabs: state.tabs.map((tab) => tab.kind === 'file-editor' && tab.id === id ? { ...tab, ...change } : tab) })),
  refreshFiles: (hostId) => set((state) => ({ fileRevisions: { ...state.fileRevisions, [hostId]: (state.fileRevisions[hostId] ?? 0) + 1 } })),
  openReport: (conversationId) => set((state) => {
    const conversation = state.snapshot?.conversations.find((item) => item.id === conversationId);
    if (!conversation) return {};
    const tab: WorkspaceTab = { id: `report:${conversationId}`, kind: 'report', conversationId, hostId: conversation.hostIds[0] ?? null };
    return { tabs: state.tabs.some((item) => item.id === tab.id) ? state.tabs : [...state.tabs, tab], ...tabSelection(state, tab) };
  }),
  selectTab: (id) => set((state) => tabSelection(state, state.tabs.find((tab) => tab.id === id))),
  closeTab: (id) => set((state) => closeTab(state, id)),
  selectConversation: (id) => set((state) => {
    const conversation = state.snapshot?.conversations.find((item) => item.id === id);
    if (!conversation) return {};
    const hostId = conversation.hostIds[0] ?? null;
    const terminal = state.tabs.find((tab) => tab.kind === 'terminal' && tab.hostId === hostId && !state.terminals[tab.terminalId]?.taskId);
    return { selectedConversationId: id, activeHostId: hostId, activeTabId: terminal?.id ?? null,
      conversationSelection: { ...state.conversationSelection, [hostKey(hostId)]: id }, agentPanelOpen: true, settingsOpen: false };
  }),
  newConversation: (hostId) => set((state) => ({ selectedConversationId: null, activeHostId: hostId,
    activeTabId: hostId === state.activeHostId ? state.activeTabId : null,
    conversationSelection: { ...state.conversationSelection, [hostKey(hostId)]: null }, agentPanelOpen: true })),
  setSettingsOpen: (settingsOpen, settingsSection) => set({ settingsOpen, settingsSection }),
  toggleAgentPanel: () => set((state) => ({ agentPanelOpen: !state.agentPanelOpen })),
  setAgentPanelWidth: (width) => set({ agentPanelWidth: Math.max(330, Math.min(620, width)) }),
  setLayoutMode: (mode) => {
    set({ layoutMode: mode });
    void window.cloudhelm?.saveLayoutSettings({ mode }).catch(() => undefined);
  },
  toggleDrawer: () => set((state) => ({ drawerOpen: !state.drawerOpen })),
  setDrawerHeight: (height) => set({ drawerHeight: Math.max(150, height) }),
  setAuxPanelWidth: (width) => set({ auxPanelWidth: Math.max(360, Math.min(620, width)) })
}));
