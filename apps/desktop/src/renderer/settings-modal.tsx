import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Icon, IconButton } from './ui/index.js';
import styles from './extension-settings.module.css';

export function SettingsModal({ title, subtitle, busy, close, children, footer }: {
  title: string; subtitle?: string; busy?: boolean; close(): void; children: ReactNode; footer?: ReactNode;
}): React.JSX.Element {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const element = ref.current!;
    element.showModal();
    element.querySelector<HTMLElement>('[data-modal-focus]')?.focus({ preventScroll: true });
    return () => { element.close(); };
  }, []);
  return <dialog ref={ref} aria-labelledby={heading} className={styles.modal} onCancel={(event) => {
    event.preventDefault(); event.stopPropagation(); if (!busy) close();
  }}>
    <header className={styles.modalHeader}><div><h2 id={heading}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
      <IconButton className={styles.modalClose} disabled={busy} onClick={close} aria-label="关闭"><Icon name="close" size={16} /></IconButton>
    </header>
    <div className={styles.modalContents}>{children}</div>
    {footer && <footer className={styles.modalFooter}>{footer}</footer>}
  </dialog>;
}
