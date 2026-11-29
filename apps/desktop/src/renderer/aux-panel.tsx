import { useUi, type WorkspaceTab } from './store.js';
import { WorkspaceSlot } from './workspace-dock.js';
import { Icon } from './ui-helpers.js';
import styles from './aux-panel.module.css';

/**
 * Right-hand auxiliary panel of the agent layout. It appears when the active
 * workspace tab is a files or report tab; the tab model stays the only source.
 */
export function AuxPanel({ closeTab }: { closeTab(tab: WorkspaceTab): void }): React.JSX.Element {
  const { snapshot, tabs, activeTabId, auxPanelWidth, settingsOpen } = useUi();
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const hidden = !activeTab || activeTab.kind === 'terminal' || settingsOpen;
  const title = activeTab?.kind === 'files' ? `${snapshot?.hosts.find((host) => host.id === activeTab.hostId)?.label ?? activeTab.hostId} · 文件` : 'AI 对话详情';
  function startResize(event: React.PointerEvent<HTMLDivElement>): void {
    event.currentTarget.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = useUi.getState().auxPanelWidth;
    const element = event.currentTarget;
    const move = (pointer: PointerEvent): void => useUi.getState().setAuxPanelWidth(startWidth + startX - pointer.clientX);
    const stop = (): void => { element.removeEventListener('pointermove', move); element.removeEventListener('pointerup', stop); element.removeEventListener('pointercancel', stop); };
    element.addEventListener('pointermove', move); element.addEventListener('pointerup', stop); element.addEventListener('pointercancel', stop);
  }
  return <aside className={styles.panel} style={{ width: auxPanelWidth }} aria-label={title} hidden={hidden}>
    <div className={styles.resizer} role="separator" aria-orientation="vertical" aria-label="调整辅助面板宽度" tabIndex={0}
      onPointerDown={startResize}
      onKeyDown={(event) => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); useUi.getState().setAuxPanelWidth(useUi.getState().auxPanelWidth + (event.key === 'ArrowLeft' ? 20 : -20)); } }} />
    <header className={styles.head}>
      <span title={title}>{title}</span>
      <button aria-label={`关闭 ${title}`} title="关闭面板" onClick={() => { if (activeTab) closeTab(activeTab); }}><Icon name="close" size={13} /></button>
    </header>
    <WorkspaceSlot id="agent-page" />
  </aside>;
}
