import { create } from 'zustand';
import { forgetConversationDrafts } from './reference-drafts.js';
import { subagentRecordIsLive } from './subagent-live.js';
import type { AppEvent, AppSnapshot, ManualFileView, ModelChoice, TaskView, TerminalViewState } from '@cloudhelm/contracts';

export interface TerminalTab extends TerminalViewState { buffer: string; offset: number }
export type WorkspaceTab = { id: string; kind: 'terminal'; terminalId: string; hostId: string }
  | { id: string; kind: 'files'; hostId: string }
  | { id: string; kind: 'file-editor'; hostId: string; file: ManualFileView; dirty: boolean; saving: boolean }
  | { id: string; kind: 'report'; conversationId: string; hostId: string | null }
  /** Singleton subagent monitor. `auto` windows pop in with the first fresh
   * live subagent and close themselves once none is left running. */
  | { id: string; kind: 'subagents'; hostId: string | null; auto: boolean }
  /** Side conversation parked in a temporary window; `conversationId` stays
   * null until the first message creates the conversation. */
  | { id: string; kind: 'side-chat'; conversationId: string | null; hostId: string | null };

/** Tabs of the workspace page strip: everything but terminals. */
export type WorkspacePageTab = Exclude<WorkspaceTab, { kind: 'terminal' }>;
/** Pages docked into the auxiliary area (agent layout) or the middle page slot
 * (SSH layout): files, report, subagent monitor, side chat. File editors keep
 * their own editor slot. */
export type DockedPageTab = Extract<WorkspaceTab, { kind: 'files' | 'report' | 'subagents' | 'side-chat' }>;

export function isWorkspacePageTab(tab: WorkspaceTab): tab is WorkspacePageTab {
  return tab.kind !== 'terminal';
}

export function isDockedPageTab(tab: WorkspaceTab): tab is DockedPageTab {
  return tab.kind === 'files' || tab.kind === 'report' || tab.kind === 'subagents' || tab.kind === 'side-chat';
}

/** Tabs of the subagent monitor are managed by the projection itself. */
export const AUX_SUBAGENTS_TAB_ID = 'aux-subagents';

interface UiState {
  snapshot: AppSnapshot | null;
  terminals: Record<string, TerminalTab>;
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  fileRevisions: Record<string, number>;
  activeHostId: string | null;
  selectedConversationId: string | null;
  /** Active window of the auxiliary area in the agent layout. Independent of
   * the middle `activeTabId` so a side window stays put while the user works
   * with terminals or file editors. */
  activeAuxTabId: string | null;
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
  /** Agent ids already acknowledged by the subagent window; a manual close
   * stays closed for these, a fresh spawn pops the window in again. */
  auxSubagentSeen: string[];
  setSnapshot(snapshot: AppSnapshot): void;
  applyEvent(event: AppEvent): void;
  openTerminal(id: string): void;
  openFiles(hostId: string): void;
  openFileEditor(hostId: string, file: ManualFileView): void;
  setFileEditorStatus(id: string, change: Partial<{ dirty: boolean; saving: boolean }>): void;
  refreshFiles(hostId: string): void;
  openReport(conversationId: string): void;
  openSideChat(conversationId: string | null): void;
  bindSideChat(tabId: string, conversationId: string): void;
  openAuxSubagents(): void;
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

/** Docked pages activate through the auxiliary window selection in the agent
 * layout; the SSH layout shows the same pages as ordinary middle tabs. */
function activatePage(state: UiState, tab: WorkspaceTab): Partial<UiState> {
  return state.layoutMode === 'agent' ? { activeAuxTabId: tab.id, settingsOpen: false } : tabSelection(state, tab);
}

/** Middle content never falls back to an auxiliary page in the agent layout. */
function middlePool(state: UiState, tabs: WorkspaceTab[]): WorkspaceTab[] {
  return state.layoutMode === 'agent' ? tabs.filter((tab) => !isDockedPageTab(tab)) : tabs;
}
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
  const explicitConversation = tab?.kind === 'terminal' ? state.terminals[tab.terminalId]?.taskId : undefined;
  // Report, subagent and side-chat tabs are temporary viewing windows: they
  // must never steal the main chat's conversation or host selection.
  const viewOnly = tab?.kind === 'report' || tab?.kind === 'subagents' || tab?.kind === 'side-chat';
  return { activeTabId: tab?.id ?? null, settingsOpen: false,
    ...(viewOnly ? {} : { activeHostId: hostId, selectedConversationId: explicitConversation ?? conversationFor(state, hostId),
      ...(explicitConversation ? { conversationSelection: { ...state.conversationSelection, [hostKey(hostId)]: explicitConversation } } : {}) }) };
}

function closeTab(state: UiState, id: string): Partial<UiState> {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  const closed = state.tabs[index];
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  if (closed && state.layoutMode === 'agent' && isDockedPageTab(closed)) {
    if (state.activeAuxTabId !== id) return { tabs, settingsOpen: state.settingsOpen };
    return { tabs, activeAuxTabId: tabs.filter((tab) => isDockedPageTab(tab)).at(-1)?.id ?? null, settingsOpen: state.settingsOpen };
  }
  const pool = middlePool(state, tabs);
  const next = (state.layoutMode !== 'agent' && closed?.kind === 'file-editor'
    ? tabs.find((tab) => tab.kind === 'files' && tab.hostId === closed.hostId) : undefined)
    ?? pool[Math.min(index, pool.length - 1)];
  return { tabs, ...(state.activeTabId === id ? tabSelection(state, next) : {}), settingsOpen: state.settingsOpen };
}

function projectSnapshot(state: UiState, snapshot: AppSnapshot): Partial<UiState> {
  const live = new Set(snapshot.conversations.map((task) => task.id));
  forgetConversationDrafts((state.snapshot?.conversations ?? []).filter((task) => !live.has(task.id)).map((task) => task.id));
  const terminals: Record<string, TerminalTab> = {};
  for (const terminal of snapshot.terminals ?? Object.values(state.terminals)) {
    if (terminal.state !== 'closed') terminals[terminal.id] = { ...terminal, buffer: state.terminals[terminal.id]?.buffer ?? '', offset: state.terminals[terminal.id]?.offset ?? 0 };
  }
  // Terminal tabs follow their session; report and bound side-chat tabs follow their conversation.
  const tabs = state.tabs.filter((tab) => tab.kind === 'terminal' ? !!terminals[tab.terminalId]
    : (tab.kind !== 'report' && tab.kind !== 'side-chat') || !tab.conversationId
      || !!snapshot.conversations.find((item) => item.id === tab.conversationId));
  // The subagent monitor is a temporary window: a fresh live subagent pops it
  // in, an auto window closes itself once none is left running. A manual
  // close is respected until a new subagent appears.
  const liveAgents = (snapshot.subagentAgents ?? []).filter(subagentRecordIsLive).map((record) => record.agentId);
  const monitor = tabs.find((tab) => tab.kind === 'subagents');
  let windowTabs = tabs;
  let windowFocus: Partial<UiState> = {};
  if (state.layoutMode === 'agent' && !monitor && liveAgents.some((id) => !state.auxSubagentSeen.includes(id))) {
    const tab: WorkspaceTab = { id: AUX_SUBAGENTS_TAB_ID, kind: 'subagents', hostId: null, auto: true };
    windowTabs = [...tabs, tab];
    windowFocus = { activeAuxTabId: tab.id };
  } else if (!liveAgents.length && monitor?.auto) {
    windowTabs = tabs.filter((tab) => tab.kind !== 'subagents');
    if (state.activeAuxTabId === monitor.id) windowFocus = { activeAuxTabId: windowTabs.filter((tab) => isDockedPageTab(tab)).at(-1)?.id ?? null };
  }
  if (state.activeAuxTabId && !windowTabs.some((tab) => tab.id === state.activeAuxTabId))
    windowFocus = { ...windowFocus, activeAuxTabId: windowTabs.filter((tab) => isDockedPageTab(tab)).at(-1)?.id ?? null };
  const next = { ...state, snapshot, terminals, tabs: windowTabs };
  const selection = state.activeTabId && !windowTabs.some((tab) => tab.id === state.activeTabId)
    ? tabSelection(next, middlePool(state, windowTabs).at(-1)) : { selectedConversationId: conversationFor(next, state.activeHostId) };
  return { snapshot, terminals, tabs: windowTabs, auxSubagentSeen: liveAgents, ...selection, ...windowFocus, settingsOpen: state.settingsOpen };
}

function updateConversation(state: UiState, id: string, change: Partial<TaskView>): Partial<UiState> {
  if (!state.snapshot) return {};
  return { snapshot: { ...state.snapshot, conversations: state.snapshot.conversations.map((item) => item.id === id ? { ...item, ...change } : item) } };
}

export const useUi = create<UiState>((set) => ({
  snapshot: null, terminals: {}, tabs: [], activeTabId: null, activeHostId: null, selectedConversationId: null, activeAuxTabId: null,
  conversationSelection: {}, currentRequests: {}, fileRevisions: {}, agentPanelOpen: true, agentPanelWidth: 400, settingsOpen: false,
  auxSubagentSeen: [],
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
    return { tabs: state.tabs.some((item) => item.id === tab.id) ? state.tabs : [...state.tabs, tab], ...activatePage(state, tab) };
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
    return { tabs: state.tabs.some((item) => item.id === tab.id) ? state.tabs : [...state.tabs, tab], ...activatePage(state, tab) };
  }),
  openSideChat: (conversationId) => set((state) => {
    const conversation = conversationId ? state.snapshot?.conversations.find((item) => item.id === conversationId) : undefined;
    if (conversationId && !conversation) return {};
    const existing = conversationId ? state.tabs.find((tab) => tab.kind === 'side-chat' && tab.conversationId === conversationId) : undefined;
    const tab: WorkspaceTab = existing ?? (conversationId
      ? { id: `side:${conversationId}`, kind: 'side-chat', conversationId, hostId: conversation?.hostIds[0] ?? null }
      : { id: `side:${crypto.randomUUID()}`, kind: 'side-chat', conversationId: null, hostId: state.activeHostId });
    return { tabs: existing ? state.tabs : [...state.tabs, tab], ...activatePage(state, tab) };
  }),
  bindSideChat: (tabId, conversationId) => set((state) => ({ tabs: state.tabs.map((tab) =>
    tab.id === tabId && tab.kind === 'side-chat'
      ? { ...tab, conversationId, hostId: state.snapshot?.conversations.find((item) => item.id === conversationId)?.hostIds[0] ?? tab.hostId }
      : tab) })),
  openAuxSubagents: () => set((state) => {
    const existing = state.tabs.find((tab) => tab.kind === 'subagents');
    const tab: WorkspaceTab = existing ?? { id: AUX_SUBAGENTS_TAB_ID, kind: 'subagents', hostId: null, auto: false };
    return { tabs: existing ? state.tabs : [...state.tabs, tab], ...activatePage(state, tab) };
  }),
  selectTab: (id) => set((state) => {
    const tab = state.tabs.find((item) => item.id === id);
    return tab && state.layoutMode === 'agent' && isDockedPageTab(tab) ? activatePage(state, tab) : tabSelection(state, tab);
  }),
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
    set((state) => {
      // Docked pages live in the auxiliary panel in agent mode and in the
      // middle tab strip in SSH mode; move the selection with them.
      const active = state.tabs.find((tab) => tab.id === state.activeTabId);
      if (mode === 'agent' && active && isDockedPageTab(active)) return { layoutMode: mode, activeAuxTabId: active.id, activeTabId: null };
      if (mode === 'ssh' && !state.activeTabId && state.activeAuxTabId) return { layoutMode: mode, activeTabId: state.activeAuxTabId, activeAuxTabId: null };
      return { layoutMode: mode };
    });
    void window.cloudhelm?.saveLayoutSettings({ mode }).catch(() => undefined);
  },
  toggleDrawer: () => set((state) => ({ drawerOpen: !state.drawerOpen })),
  setDrawerHeight: (height) => set({ drawerHeight: Math.max(150, height) }),
  setAuxPanelWidth: (width) => set({ auxPanelWidth: Math.max(360, Math.min(620, width)) })
}));
