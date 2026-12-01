import { useUi } from './store.js';
import { DockedSurface } from './workspace-dock.js';
import { drawerTab, isDockedPageTab } from './workspace-selection.js';
import { TerminalView } from './terminal-view.js';
import { ReportPage } from './workspace-pages.js';
import { FilesPage } from './files-page.js';
import { RemoteFileEditor } from './remote-file-editor.js';
import { StreamArea } from './stream-area.js';
import { SubagentMonitor } from './subagent-monitor.js';
import { subagentRecordIsLive } from './subagent-live.js';
import { SideChatWindow } from './side-chat-window.js';
import { ModelSettingsDialog } from './model-settings.js';
import type { LayoutProps } from './layout-props.js';
import panelStyles from './agent-panel.module.css';
import styles from './workspace-dock.module.css';

type SurfaceProps = Pick<LayoutProps, 'connectHost' | 'quoteTerminal' | 'setError' | 'closeTab'> & {
  hiddenInputs: string[];
  openInput(id: string): void;
  reportConversationError(message: string): void;
  registerNavigationGuard(guard: ((next: () => void) => void) | null): void;
  reportTerminal(terminalId: string, message: string): void;
};

export function WorkspaceSurfaces({ connectHost, quoteTerminal, setError, reportTerminal, reportConversationError,
  hiddenInputs, openInput, registerNavigationGuard, closeTab }: SurfaceProps): React.JSX.Element {
  const { layoutMode, tabs, terminals, activeTabId, activeAuxTabId, snapshot, activeHostId, selectedConversationId, settingsOpen, settingsSection, drawerOpen, agentPanelOpen } = useUi();
  const activeTerminalId = layoutMode === 'agent' ? (drawerOpen ? drawerTab(tabs, activeTabId)?.id : undefined) : activeTabId;
  const host = snapshot?.hosts.find((item) => item.id === activeHostId);
  const conversation = snapshot?.conversations.find((item) => item.id === selectedConversationId);
  return <>
    <DockedSurface slot={`${layoutMode}-terminal`}>
      {tabs.map((tab) => tab.kind === 'terminal' && terminals[tab.terminalId] && <div className={styles.surface} key={tab.id} hidden={settingsOpen || activeTerminalId !== tab.id}>
        <TerminalView terminalId={tab.terminalId} report={(message) => reportTerminal(tab.terminalId, message)}
          onQuote={quoteTerminal} onNewTerminal={() => void connectHost(tab.hostId, true)} />
      </div>)}
    </DockedSurface>
    <DockedSurface slot={`${layoutMode}-page`}>
      {tabs.map((tab) => {
        if (!isDockedPageTab(tab)) return null;
        const visible = !settingsOpen && tab.id === (layoutMode === 'agent' ? activeAuxTabId : activeTabId);
        const task = tab.kind === 'report' ? snapshot?.conversations.find((item) => item.id === tab.conversationId) : undefined;
        return <div className={`${styles.surface}${tab.kind === 'side-chat' ? ` ${panelStyles.panel}` : ''}`} key={tab.id} hidden={!visible}>
          {tab.kind === 'files' ? <FilesPage hostId={tab.hostId} host={snapshot?.hosts.find((item) => item.id === tab.hostId)?.label ?? tab.hostId}
            report={setError} visible={visible} />
            : tab.kind === 'report' ? task && <ReportPage conversation={task} operations={snapshot?.operations.filter((item) => item.taskId === task.id) ?? []}
              messages={snapshot?.messages ?? []} selectedConversationId={selectedConversationId} report={setError} />
            : tab.kind === 'subagents' ? <SubagentMonitor records={(snapshot?.subagentAgents ?? []).filter(subagentRecordIsLive)}
              actions={snapshot?.subagentActions ?? {}} report={setError} />
            : snapshot && <SideChatWindow tab={tab} snapshot={snapshot} report={setError} openInput={openInput} hiddenInputs={hiddenInputs} visible={visible} />}
        </div>;
      })}
    </DockedSurface>
    <DockedSurface slot={`${layoutMode}-editor`}>
      {tabs.map((tab) => tab.kind === 'file-editor' && <div className={styles.surface} key={tab.id} hidden={settingsOpen || tab.id !== activeTabId}>
        <RemoteFileEditor tab={tab} active={!settingsOpen && tab.id === activeTabId}
          connected={snapshot?.hosts.some((host) => host.id === tab.hostId && host.status === 'connected' && !host.archived) === true}
          close={() => closeTab(tab)} />
      </div>)}
    </DockedSurface>
    <DockedSurface slot={`${layoutMode}-chat`}>
      {snapshot && <StreamArea snapshot={snapshot} host={host} conversation={conversation} report={reportConversationError}
        hiddenInputs={hiddenInputs} openInput={openInput} visible={!settingsOpen && (layoutMode === 'agent' || agentPanelOpen)} />}
    </DockedSurface>
    <DockedSurface slot={`${layoutMode}-settings`}>
      {settingsOpen && snapshot && <ModelSettingsDialog current={snapshot.profile} initialSection={settingsSection} close={() => useUi.getState().setSettingsOpen(false)}
        report={setError} registerNavigationGuard={registerNavigationGuard} />}
    </DockedSurface>
  </>;
}
