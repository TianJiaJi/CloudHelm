import { useLayoutEffect, useRef, type ReactNode } from 'react';
import styles from './agent-composer.module.css';

const MARGIN = 8;
const PREFERRED_WIDTH = 276;

/** Shares the parent's native popover; remains inside its light-dismiss and focus scope. */
export function ComposerMenuFlyout({ anchor, id, label, focus, close, children }: {
  anchor: HTMLButtonElement; id: string; label: string; focus: boolean; close(restoreFocus?: boolean): void; children: ReactNode;
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current!;
    const parent = anchor.closest<HTMLElement>('[role="menu"]') ?? anchor;
    function position(): void {
      const box = parent.getBoundingClientRect();
      const left = box.left - MARGIN, right = window.innerWidth - box.right - MARGIN;
      // Prefer the left (typical right-rail composer) if it fits, otherwise open
      // toward the side with room, shrinking only if neither side fits.
      const onLeft = left >= PREFERRED_WIDTH || (right < PREFERRED_WIDTH && left >= right);
      const width = Math.max(0, Math.min(PREFERRED_WIDTH, onLeft ? left : right));
      panel.style.width = `${width}px`;
      panel.style.left = `${onLeft ? box.left - width : box.right}px`;
      const y = anchor.getBoundingClientRect().top;
      panel.style.top = `${Math.max(MARGIN, Math.min(y, window.innerHeight - panel.offsetHeight - MARGIN))}px`;
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(parent); observer.observe(panel);
    window.addEventListener('resize', position);
    return () => { observer.disconnect(); window.removeEventListener('resize', position); };
  }, [anchor]);
  useLayoutEffect(() => {
    if (focus) ref.current?.querySelector<HTMLElement>('input[type="search"], [role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [focus]);
  return <div ref={ref} id={id} className={styles.flyout} role="menu" aria-label={label} onKeyDown={(event) => {
    if (event.key === 'Escape' || (event.key === 'ArrowLeft' && !(event.target instanceof HTMLInputElement))) {
      event.preventDefault(); event.stopPropagation(); close(true);
    }
  }}>{children}</div>;
}
