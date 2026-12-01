import { LayoutSwitcher } from './layout-switcher.js';
import { isMacPlatform } from './shortcuts.js';
import styles from './window-chrome.module.css';

/** The native caption buttons occupy the region outside the Window Controls Overlay safe area. */
export function WindowChrome(): React.JSX.Element {
  return <header className={styles.bar} data-mac={isMacPlatform()}>
    <div className={styles.safeArea}>
      <LayoutSwitcher />
      <div className={styles.brand}><span>CloudHelm</span></div>
    </div>
  </header>;
}
