import { useUi, type WorkspaceTab } from './store.js';
import { isDockedPageTab, isWorkspacePageTab, workspaceTabLabel } from './workspace-selection.js';
import { Icon } from './ui-helpers.js';
import styles from './remote-file-editor.module.css';

/** Tab strip of one area. `aux` lists the temporary windows docked into the
 * right-hand auxiliary panel (files, report, subagent monitor, side chats);
 * `middle` lists the file editors of the main area. Each area keeps its own
 * selection so a side window never fights the editor the user is working in. */
export function AgentPageTabs({ scope, closeTab, navigate }: {
  scope: 'middle' | 'aux'; closeTab(tab: WorkspaceTab): void; navigate(work: () => void): void;
}): React.JSX.Element | null {
  const { tabs, activeTabId, activeAuxTabId, snapshot, settingsOpen } = useUi();
  const pages = tabs.filter(isWorkspacePageTab).filter((tab) => scope === 'aux' ? isDockedPageTab(tab) : !isDockedPageTab(tab));
  const active = scope === 'aux' ? activeAuxTabId : activeTabId;
  if (!pages.length || settingsOpen) return null;
  return <nav className={styles.tabs} aria-label={scope === 'aux' ? '右侧临时窗口' : '工作区页面'}>
    {pages.map((tab) => {
      const name = workspaceTabLabel(tab, snapshot, (hostId) => snapshot?.hosts.find((host) => host.id === hostId)?.label ?? hostId);
      return <div key={tab.id} className={styles.tab} data-active={tab.id === active || undefined}>
        <button type="button" aria-current={tab.id === active ? 'page' : undefined} title={tab.kind === 'file-editor' ? tab.file.path : name}
          onClick={() => navigate(() => useUi.getState().selectTab(tab.id))}>
          <Icon name={tab.kind === 'file-editor' ? 'file' : tab.kind === 'files' ? 'folder' : tab.kind === 'subagents' ? 'sparkles' : 'chat'} size={14} />{name}
          {tab.kind === 'file-editor' && tab.dirty && <small aria-label="未保存">●</small>}
        </button>
        <button aria-label={`关闭 ${name}`} title="关闭标签" onClick={() => navigate(() => closeTab(tab))}><Icon name="close" size={12} /></button>
      </div>;
    })}
  </nav>;
}
