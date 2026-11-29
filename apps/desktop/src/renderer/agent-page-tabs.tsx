import { useUi, type WorkspaceTab } from './store.js';
import { Icon } from './ui-helpers.js';
import styles from './remote-file-editor.module.css';

export function AgentPageTabs({ closeTab, navigate }: { closeTab(tab: WorkspaceTab): void; navigate(work: () => void): void }): React.JSX.Element | null {
  const { tabs, activeTabId, snapshot, settingsOpen } = useUi();
  const pages = tabs.filter((tab) => tab.kind !== 'terminal');
  if (!pages.length || settingsOpen) return null;
  return <nav className={styles.tabs} aria-label="工作区页面">
    {pages.map((tab) => {
      const name = tab.kind === 'file-editor' ? tab.file.path.split('/').at(-1) ?? tab.file.path
        : tab.kind === 'files' ? `${snapshot?.hosts.find((host) => host.id === tab.hostId)?.label ?? tab.hostId} · 文件` : 'AI 对话详情';
      return <div key={tab.id} className={styles.tab} data-active={tab.id === activeTabId || undefined}>
        <button type="button" aria-current={tab.id === activeTabId ? 'page' : undefined} title={tab.kind === 'file-editor' ? tab.file.path : name}
          onClick={() => navigate(() => useUi.getState().selectTab(tab.id))}>
          <Icon name={tab.kind === 'file-editor' ? 'file' : tab.kind === 'files' ? 'folder' : 'chat'} size={14} />{name}
          {tab.kind === 'file-editor' && tab.dirty && <small aria-label="未保存">●</small>}
        </button>
        <button aria-label={`关闭 ${name}`} title="关闭标签" onClick={() => navigate(() => closeTab(tab))}><Icon name="close" size={12} /></button>
      </div>;
    })}
  </nav>;
}
