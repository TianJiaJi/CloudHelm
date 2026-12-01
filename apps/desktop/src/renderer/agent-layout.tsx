import { useUi } from './store.js';
import { WorkspaceSlot } from './workspace-dock.js';
import { HostTree } from './host-tree.js';
import { TerminalDrawer } from './terminal-drawer.js';
import { AuxPanel } from './aux-panel.js';
import { AgentPageTabs } from './agent-page-tabs.js';
import { Icon, reviewLabel, statusLabel } from './ui-helpers.js';
import type { LayoutProps } from './layout-props.js';
import { PanelSurface, Pill } from './ui/index.js';
import panelStyles from './agent-panel.module.css';
import styles from './agent-layout.module.css';
import sharedStyles from './ui.module.css';

/**
 * Chat-first layout: host tree on the left, the full-width assistant stream in
 * the middle, an aux panel for files/report tabs, and the terminal drawer below.
 */
export function AgentLayout({ connecting, appVersion, navigate, connectHost, disconnect, closeTab,
  quoteTerminal, openHostDialog, reportTerminalError, hostActions, conversationActions }: LayoutProps): React.JSX.Element {
  const { snapshot, activeHostId, selectedConversationId, settingsOpen, drawerOpen, layoutMode, activeTabId, tabs } = useUi();
  const conversation = snapshot?.conversations.find((item) => item.id === selectedConversationId);
  const editing = tabs.some((tab) => tab.id === activeTabId && tab.kind === 'file-editor');
  const activeHost = snapshot?.hosts.find((host) => host.id === activeHostId);
  return <div className={`${styles.shell} ${sharedStyles.mode}`} data-mode="agent" hidden={layoutMode !== 'agent'}>
    <div className={styles.row}>
      <HostTree connecting={connecting} appVersion={appVersion} navigate={navigate} connectHost={connectHost}
        openHostDialog={openHostDialog} hostActions={hostActions} conversationActions={conversationActions} />
      <PanelSurface as="main" className={styles.workspace}>
        <WorkspaceSlot id="agent-settings" hidden={!settingsOpen} />
        <header className={styles.topbar} hidden={settingsOpen || editing}>
          <span className={styles.crumb} title={conversation?.goal}>
            <span>{activeHost ? activeHost.label : '自由对话'}</span>
            <Icon name="chevron" size={11} />
            <strong>{conversation ? conversation.goal : '新对话'}</strong>
          </span>
          {activeHost && (window.cloudhelm.unreviewedSafety
            ? <Pill className={styles.topbarPill} title="免审模式：审核链路已停用；关闭 CLOUDHELM_UNREVIEWED 后恢复">免审模式</Pill>
            : <Pill className={styles.topbarPill} title="当前对话的权限档位；切换请使用输入框的权限选择">{reviewLabel[conversation?.reviewModesByHost?.[activeHost.id] ?? activeHost.defaultMode]}</Pill>)}
          {conversation && <small className={styles.topbarMeta}>{statusLabel[conversation.status]}</small>}
          {conversation && <button type="button" title="查看执行详情" onClick={() => useUi.getState().openReport(conversation.id)}><Icon name="plan" size={13} />详情</button>}
          <button type="button" title="打开旁路对话，在右侧临时窗口中单独进行" onClick={() => useUi.getState().openSideChat(null)}><Icon name="chat" size={13} />旁路</button>
          <button aria-pressed={drawerOpen} onClick={() => useUi.getState().toggleDrawer()}><Icon name="terminal" size={14} />终端</button>
        </header>
        <AgentPageTabs scope="middle" closeTab={closeTab} navigate={navigate} />
        <WorkspaceSlot id="agent-editor" hidden={settingsOpen || !editing} />
        <WorkspaceSlot id="agent-chat" className={`${styles.stream} ${panelStyles.panel}${!conversation ? ` ${styles.newThread}` : ''}`} hidden={settingsOpen || editing} />
      </PanelSurface>
      <AuxPanel closeTab={closeTab} navigate={navigate} />
    </div>
    <TerminalDrawer hidden={settingsOpen || !drawerOpen} quoteTerminal={quoteTerminal} disconnect={disconnect} closeTab={closeTab} connectHost={connectHost} reportTerminalError={reportTerminalError} />
  </div>;
}
