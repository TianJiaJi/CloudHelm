import { terminalPresentation } from './execution-workspace-view.js';
import { Fragment, useEffect, useRef, useState } from 'react';
import { registerHostTreeSearch } from './host-tree-actions.js';
import type { HostView, TaskView } from '@cloudhelm/contracts';
import { useUi, type WorkspaceTab } from './store.js';
import { TerminalControl } from './terminal-control.js';
import { terminalActions } from './terminal-actions.js';
import { PanelChrome } from './panel-chrome.js';
import { Icon, statusLabel } from './ui-helpers.js';
import { AnchoredMenu } from './anchored-menu.js';
import { MenuEntryList, openContextMenu, type ContextMenuEntry } from './context-menu.js';
import { WorkspaceSlot } from './workspace-dock.js';
import { conversationHostKey, hostLineage } from './host-lineage.js';
import type { LayoutProps } from './layout-props.js';
import { Badge, Button, PanelSurface, StatusDot } from './ui/index.js';
import styles from './ui.module.css';

/** Terminal-first layout. Docked content is shared with the Agent layout. */
export function SshLayout({ connecting, appVersion, navigate, connectHost, disconnect, closeTab,
  quoteTerminal, openHostDialog, reportTerminalError, hostActions, conversationActions, tabActions }: LayoutProps): React.JSX.Element {
  const ui = useUi();
  const { snapshot, terminals, tabs, activeTabId, activeHostId, selectedConversationId, settingsOpen, agentPanelOpen } = ui;
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    registerHostTreeSearch('ssh', () => search.current?.focus());
    return () => registerHostTreeSearch('ssh', null);
  }, []);
  const [hostMenu, setHostMenu] = useState<{ hostId: string; anchor: HTMLButtonElement } | null>(null);
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const activeTerminal = activeTab?.kind === 'terminal' ? terminals[activeTab.terminalId] : undefined;
  const conversation = snapshot?.conversations.find((item) => item.id === selectedConversationId);
  const activeHost = snapshot?.hosts.find((host) => host.id === activeHostId);
  const hostName = (hostId: string): string => snapshot?.hosts.find((host) => host.id === hostId)?.label ?? hostId;
  const pendingCount = (snapshot?.approvals.length ?? 0) + (snapshot?.inputs.length ?? 0);
  const hosts = snapshot?.hosts.filter((host) => !host.archived) ?? [];
  const needle = query.trim().toLowerCase();
  const visibleHosts = hosts.filter((host) => [host.label, host.address, host.username, host.group ?? ''].some((value) => value.toLowerCase().includes(needle)));
  const groups = [...new Set(visibleHosts.map((host) => host.group?.trim() || ''))].sort((a, b) => a && b ? a.localeCompare(b) : a ? -1 : b ? 1 : 0);

  function tabLabel(tab: WorkspaceTab): string {
    if (tab.kind === 'files') return `${hostName(tab.hostId)} · 文件`;
    if (tab.kind === 'file-editor') return tab.file.path.split('/').at(-1) ?? tab.file.path;
    if (tab.kind === 'report') return 'AI 对话详情';
    const terminal = terminals[tab.terminalId];
    return `${hostName(tab.hostId)}${terminal && snapshot ? ` · ${terminalPresentation(terminal, snapshot).label}` : ''}`;
  }

  return <div className={`${styles.mode} ${styles.sshMode}`} data-mode="ssh" hidden={ui.layoutMode !== 'ssh'}>
    <PanelSurface as="aside" className={styles.sidebar}>
      <div className={styles.sidebarTitle}><Icon name="server" size={17} /><div><strong>连接管理</strong><small>SSH 工作区</small></div></div>
      <div className={styles.sectionHead}><span>远程主机</span><button title="添加主机" aria-label="添加主机" onClick={openHostDialog}><Icon name="plus" /></button></div>
      {!!hosts.length && <label className={styles.hostSearch}><Icon name="search" size={13} /><input ref={search} value={query} placeholder="筛选主机"
        aria-label="筛选主机" onChange={(event) => setQuery(event.target.value)} /></label>}
      <div className={styles.hostList}>{groups.map((group) => <Fragment key={group}>
        {(group || groups.length > 1) && <h3 className={styles.hostGroupLabel}>{group || '未分组'}</h3>}
        {visibleHosts.filter((host) => (host.group?.trim() || '') === group).map((host) => {
        const lineage = hostLineage(host, snapshot?.hosts ?? []);
        const working = snapshot?.conversations.find((item) => item.hostIds.some((id) => lineage.includes(id)) && ['running', 'waiting-review', 'waiting-user', 'recovering', 'human-control'].includes(item.status));
        return <div className={`${styles.hostRow} ${activeHostId && lineage.includes(activeHostId) ? styles.selected : ''}`} key={host.id}
          onContextMenu={(event) => openContextMenu(event, hostActions(host), `${host.label} 主机操作`)}>
          <button className={styles.hostSelect} onClick={() => navigate(() => void connectHost(host.id))} aria-label={`${host.label} ${host.username}@${host.address}`} title={`${host.username}@${host.address}:${host.port}`} disabled={connecting.includes(host.id)}>
            <Icon name="server" /><span>{host.label}{(connecting.includes(host.id) || working) && <small>{connecting.includes(host.id) ? '正在连接…' : statusLabel[working!.status]}</small>}</span>
            <StatusDot active={host.status === 'connected'} />
          </button>
          <button className={styles.hostMore} aria-label={`${host.label} 更多操作`} title="主机操作" aria-haspopup="menu" aria-expanded={hostMenu?.hostId === host.id}
            onClick={(event) => setHostMenu(hostMenu?.hostId === host.id ? null : { hostId: host.id, anchor: event.currentTarget })}><Icon name="more" /></button>
          {hostMenu?.hostId === host.id && <AnchoredMenu anchor={hostMenu.anchor} label={`${host.label} 主机操作`} close={() => setHostMenu(null)}>
            <MenuEntryList entries={hostActions(host)} close={() => setHostMenu(null)} />
          </AnchoredMenu>}
        </div>;
      })}</Fragment>)}{!hosts.length ? <button className={styles.addHostEmpty} onClick={openHostDialog}><Icon name="plus" />添加第一台主机</button>
        : !visibleHosts.length && <p className={styles.historyEmpty}>没有匹配的主机。</p>}</div>
      <details className={styles.historyFold}>
        <summary><Icon name="history" size={13} />AI 对话历史 <small>{snapshot?.conversations.length ?? 0}</small></summary>
        <div className={styles.historyList}>
          <button className={styles.newChatSmall} title="新的自由对话" aria-label="新的自由对话" onClick={() => navigate(() => useUi.getState().newConversation(null))}><Icon name="plus" size={13} />新对话</button>
          {snapshot && <HistoryList hosts={snapshot.hosts} select={(id) => navigate(() => useUi.getState().selectConversation(id))} menu={conversationActions} />}
        </div>
      </details>
      <div className={styles.sidebarFoot}><button className={settingsOpen ? styles.selected : ''} onClick={() => navigate(() => useUi.getState().setSettingsOpen(!settingsOpen))}><Icon name="settings" />设置</button><small>{appVersion ? `CloudHelm · ${appVersion}` : 'CloudHelm'}</small></div>
    </PanelSurface>

    <PanelSurface as="main" className={styles.workspace}>
      <header className={styles.toolbar}><span className={styles.sessionLabel}><Icon name="terminal" size={14} />会话</span><div className={styles.tabs}>{tabs.map((tab) => <div key={tab.id} className={`${styles.tab} ${!settingsOpen && activeTabId === tab.id ? styles.activeTab : ''}`}
        onContextMenu={(event) => openContextMenu(event, tabActions(tab), `${tabLabel(tab)} 标签操作`)}
        onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
        onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); event.stopPropagation(); navigate(() => closeTab(tab)); } }}>
        <button className={styles.tabSelect} aria-current={activeTabId === tab.id && !settingsOpen ? 'page' : undefined} title={tab.kind === 'terminal' && terminals[tab.terminalId] && snapshot ? terminalPresentation(terminals[tab.terminalId]!, snapshot).title : tab.kind === 'file-editor' ? `${hostName(tab.hostId)} · ${tab.file.path}` : tabLabel(tab)} onClick={() => navigate(() => useUi.getState().selectTab(tab.id))}><Icon name={tab.kind === 'terminal' ? 'terminal' : tab.kind === 'files' ? 'folder' : tab.kind === 'file-editor' ? 'file' : 'chat'} size={14} /><span>{tabLabel(tab)}</span>{tab.kind === 'file-editor' && tab.dirty && <small aria-label="未保存">●</small>}</button>
        <button className={styles.tabClose} aria-label={`关闭 ${tabLabel(tab)}`} title="关闭标签" onClick={() => navigate(() => closeTab(tab))}><Icon name="close" size={12} /></button>
      </div>)}</div>{activeHost && <button title="新终端" aria-label="新终端" onClick={() => navigate(() => void connectHost(activeHost.id, true))}><Icon name="plus" /></button>}
        {!agentPanelOpen && <button className={styles.panelButton} title="展开 AI 助手" onClick={useUi.getState().toggleAgentPanel}><Icon name="chat" />AI 助手{pendingCount > 0 && <Badge>{pendingCount}</Badge>}</button>}</header>
      <WorkspaceSlot id="ssh-settings" hidden={!settingsOpen} />
      <div className={styles.terminalArea} hidden={settingsOpen || !activeTerminal}>
        {activeTerminal && <>
          <div className={styles.terminalToolbar}><span title={snapshot ? terminalPresentation(activeTerminal, snapshot).title : undefined}><StatusDot active />{hostName(activeTerminal.hostId)} · {snapshot ? terminalPresentation(activeTerminal, snapshot).label : 'SSH 终端'}</span>
            <TerminalControl key={activeTerminal.id} terminal={activeTerminal} report={reportTerminalError} />
            <button title="查找终端输出" aria-label="查找终端输出" onClick={() => terminalActions(activeTerminal.id)?.find()}><Icon name="search" size={14} /></button>
            <button title="引用选区，或最后一条命令及其全部输出" onClick={quoteTerminal}>引用输出</button>
            <button onClick={() => useUi.getState().openFiles(activeTerminal.hostId)}><Icon name="folder" size={13} />文件</button>
            {activeHost && <button title="断开 SSH" aria-label="断开 SSH" onClick={() => disconnect(activeHost)}><Icon name="disconnect" size={13} /></button>}
          </div>
          {activeTerminal.taskId && <div className={styles.terminalNotice}>{activeTerminal.replacementTerminalId ? 'AI 已切换到新的专用终端。此终端保留供你查看输出或继续人工操作。' : activeTerminal.state === 'human' ? '可以直接输入命令；只有发送消息或点击“继续 AI”才会启动 AI。' : 'AI 执行期间禁止输入。按 Ctrl+C 或点击“停止”，待命令退出后即可输入；停止不会启动新对话。'}</div>}
        </>}
        <WorkspaceSlot id="ssh-terminal" />
      </div>
      <WorkspaceSlot id="ssh-page" hidden={settingsOpen || (activeTab?.kind !== 'files' && activeTab?.kind !== 'report')} />
      <WorkspaceSlot id="ssh-editor" hidden={settingsOpen || activeTab?.kind !== 'file-editor'} />
      {!settingsOpen && !activeTab && <div className={styles.empty}>
        <div className={styles.terminalArt} aria-hidden="true"><span className={styles.emptyGlyph}><Icon name="terminal" size={38} /></span></div>
        <span className={styles.eyebrow}>SSH / WORKSPACE</span>
        <h1>{activeHost ? activeHost.label : '从这里连接服务器'}</h1>
        <p>{activeHost ? '打开一个新的 SSH 会话，继续你的工作。' : hosts.length ? '从左侧选择主机，即可打开独立的 SSH 终端。' : '添加一台远程主机，开始你的第一个 SSH 会话。'}</p>
        <Button variant="primary" onClick={() => activeHost ? void connectHost(activeHost.id) : openHostDialog()}><Icon name={activeHost ? 'terminal' : 'plus'} size={15} />{activeHost ? '连接主机' : '添加主机'}</Button>
      </div>}
    </PanelSurface>
    {agentPanelOpen && !settingsOpen && <PanelResizer />}
    <PanelSurface as="aside" className={styles.agentPanel} style={{ width: ui.agentPanelWidth }} hidden={!agentPanelOpen || settingsOpen}>
      {snapshot && <PanelChrome snapshot={snapshot} host={activeHost} conversation={conversation}>
        <WorkspaceSlot id="ssh-chat" />
      </PanelChrome>}
    </PanelSurface>
  </div>;
}

function HistoryList({ hosts, select, menu }: {
  hosts: HostView[]; select(id: string): void; menu(conversation: TaskView): ContextMenuEntry[];
}): React.JSX.Element {
  const snapshot = useUi((state) => state.snapshot);
  const selected = useUi((state) => state.selectedConversationId);
  const conversations = [...(snapshot?.conversations ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);
  const groups = new Map<string, typeof conversations>();
  for (const conversation of conversations) {
    const key = conversationHostKey(conversation, hosts);
    groups.set(key, [...(groups.get(key) ?? []), conversation]);
  }
  return <>{[...groups].map(([key, items]) => <details key={key} className={styles.historyGroup} open>
    <summary>{key === 'chat' ? '自由对话' : key === 'legacy' ? '旧版多主机记录' : hosts.find((host) => host.id === key)?.label ?? '历史主机'}</summary>
    {items.map((item) => <button key={item.id} className={`${styles.historyRow} ${selected === item.id ? styles.selected : ''}`}
      onContextMenu={(event) => openContextMenu(event, menu(item), `${item.goal} 对话操作`)}
      onClick={() => select(item.id)}>
      <Icon name="chat" size={13} /><span>{item.goal}<small>{statusLabel[item.status]}</small></span>
    </button>)}
  </details>)}{!conversations.length && <p className={styles.historyEmpty}>发送第一条消息后，对话会自动保存在这里。</p>}</>;
}

function PanelResizer(): React.JSX.Element {
  function resize(event: React.PointerEvent<HTMLDivElement>): void {
    event.currentTarget.setPointerCapture(event.pointerId);
    const initialX = event.clientX;
    const initialWidth = useUi.getState().agentPanelWidth;
    const element = event.currentTarget;
    const move = (pointer: PointerEvent): void => useUi.getState().setAgentPanelWidth(initialWidth + initialX - pointer.clientX);
    const stop = (): void => { element.removeEventListener('pointermove', move); element.removeEventListener('pointerup', stop); element.removeEventListener('pointercancel', stop); };
    element.addEventListener('pointermove', move); element.addEventListener('pointerup', stop); element.addEventListener('pointercancel', stop);
  }
  return <div className={styles.panelResizer} role="separator" aria-label="调整 AI 助手宽度" aria-orientation="vertical" tabIndex={0} onPointerDown={resize}
    onKeyDown={(event) => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); useUi.getState().setAgentPanelWidth(useUi.getState().agentPanelWidth + (event.key === 'ArrowLeft' ? 20 : -20)); } }} />;
}
