import { useUi } from './store.js';
import { ModelSettingsDialog } from './model-settings.js';
import { StreamArea } from './stream-area.js';
import { HostTree } from './host-tree.js';
import { TerminalDrawer } from './terminal-drawer.js';
import { AuxPanel } from './aux-panel.js';
import { Icon, reviewLabel, statusLabel } from './ui-helpers.js';
import type { LayoutProps } from './layout-props.js';
import { PanelSurface, Pill } from './ui/index.js';
import panelStyles from './agent-panel.module.css';
import styles from './agent-layout.module.css';

/**
 * Chat-first layout: host tree on the left, the full-width assistant stream in
 * the middle, an aux panel for files/report tabs, and the terminal drawer below.
 */
export function AgentLayout({ connecting, hiddenInputs, appVersion, navigate, connectHost, disconnect, closeTab,
  quoteTerminal, openInput, openHostDialog, setError, reportTerminalError, reportConversationError, hostActions,
  conversationActions, registerNavigationGuard }: LayoutProps): React.JSX.Element {
  const { snapshot, activeHostId, selectedConversationId, settingsOpen, drawerOpen } = useUi();
  const conversation = snapshot?.conversations.find((item) => item.id === selectedConversationId);
  const activeHost = snapshot?.hosts.find((host) => host.id === activeHostId);
  return <div className={styles.shell}>
    <div className={styles.row}>
      <HostTree connecting={connecting} appVersion={appVersion} navigate={navigate} connectHost={connectHost}
        openHostDialog={openHostDialog} hostActions={hostActions} conversationActions={conversationActions} />
      <PanelSurface as="main" className={styles.workspace}>
        {settingsOpen && snapshot
          ? <ModelSettingsDialog current={snapshot.profile} close={() => useUi.getState().setSettingsOpen(false)} report={setError} registerNavigationGuard={registerNavigationGuard} />
          : <>
            <header className={styles.topbar}>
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
              <button aria-pressed={drawerOpen} onClick={() => useUi.getState().toggleDrawer()}><Icon name="terminal" size={13} />终端</button>
            </header>
            <div className={`${styles.stream} ${panelStyles.panel}`}>
              {snapshot ? <StreamArea snapshot={snapshot} host={activeHost} conversation={conversation} report={reportConversationError} hiddenInputs={hiddenInputs} openInput={openInput} />
                : <div className={styles.loading}>正在加载…</div>}
            </div>
          </>}
      </PanelSurface>
      <AuxPanel report={setError} closeTab={closeTab} />
    </div>
    <TerminalDrawer quoteTerminal={quoteTerminal} disconnect={disconnect} closeTab={closeTab} connectHost={connectHost} reportTerminalError={reportTerminalError} />
  </div>;
}
