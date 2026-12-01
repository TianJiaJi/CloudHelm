import { isDockedPageTab, useUi, type WorkspaceTab } from './store.js';
import { WorkspaceSlot } from './workspace-dock.js';
import { AgentPageTabs } from './agent-page-tabs.js';
import { workspaceTabLabel } from './workspace-selection.js';
import styles from './aux-panel.module.css';

/** Right-hand auxiliary panel of the agent layout: a temporary window area
 * for files, the execution report, the subagent monitor and side chats. It is
 * empty while no such window is active; its own tab strip switches or closes
 * the windows without touching the main chat or editor. */
export function AuxPanel({ closeTab, navigate }: {
  closeTab(tab: WorkspaceTab): void; navigate(work: () => void): void;
}): React.JSX.Element {
  const { snapshot, tabs, activeAuxTabId, auxPanelWidth, settingsOpen } = useUi();
  const activeTab = tabs.find((tab) => tab.id === activeAuxTabId);
  const page = activeTab && isDockedPageTab(activeTab) ? activeTab : undefined;
  const hidden = !page || settingsOpen;
  const title = page ? workspaceTabLabel(page, snapshot, (hostId) => snapshot?.hosts.find((host) => host.id === hostId)?.label ?? hostId) : '临时窗口';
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
    <AgentPageTabs scope="aux" closeTab={closeTab} navigate={navigate} />
    <WorkspaceSlot id="agent-page" />
  </aside>;
}
