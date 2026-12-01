import { Icon } from './ui/icon.js';
import { useUi } from './store.js';
import styles from './layout-switcher.module.css';

const modes = [{ id: 'ssh', label: 'SSH', icon: 'terminal' }, { id: 'agent', label: 'Agent', icon: 'sparkles' }] as const;

export function LayoutSwitcher(): React.JSX.Element {
  const layoutMode = useUi((state) => state.layoutMode);
  return <div className={styles.switcher} role="radiogroup" aria-label="界面布局模式" data-mode={layoutMode}
    onKeyDown={(event) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 'ssh' : event.key === 'End' ? 'agent' : layoutMode === 'ssh' ? 'agent' : 'ssh';
      event.currentTarget.querySelector<HTMLButtonElement>(`[data-value="${next}"]`)?.focus();
      if (next !== layoutMode) useUi.getState().setLayoutMode(next);
    }}>
    <span className={styles.indicator} aria-hidden="true" />
    {modes.map(({ id, label, icon }) => <button type="button" key={id} className={styles.option} role="radio"
      data-value={id} aria-checked={id === layoutMode} tabIndex={id === layoutMode ? 0 : -1}
      onClick={() => { if (id !== layoutMode) useUi.getState().setLayoutMode(id); }}>
      <span className={styles.glyph}><Icon name={icon} size={13} /></span>{label}
    </button>)}
  </div>;
}
