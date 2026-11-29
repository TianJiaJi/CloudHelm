import { createContext, useCallback, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import styles from './workspace-dock.module.css';

type SlotId = `ssh-${'terminal' | 'page' | 'chat' | 'settings'}` | `agent-${'terminal' | 'page' | 'chat' | 'settings'}`;
// The pinned Chromium supports state-preserving moves; the ES2022 DOM typings do not expose them yet.
type DockTarget = HTMLDivElement & { moveBefore?(node: Node, reference: Node | null): void };
type SlotMap = Partial<Record<SlotId, DockTarget | null>>;
const Slots = createContext<SlotMap>({});
const RegisterSlot = createContext<(id: SlotId, node: HTMLDivElement | null) => void>(() => undefined);

export function WorkspaceDock({ children }: { children: ReactNode }): React.JSX.Element {
  const [slots, setSlots] = useState<SlotMap>({});
  const register = useCallback((id: SlotId, node: HTMLDivElement | null) => {
    setSlots((previous) => previous[id] === node ? previous : { ...previous, [id]: node });
  }, []);
  return <RegisterSlot.Provider value={register}><Slots.Provider value={slots}>{children}</Slots.Provider></RegisterSlot.Provider>;
}

export function WorkspaceSlot({ id, hidden, className }: { id: SlotId; hidden?: boolean; className?: string }): React.JSX.Element {
  const register = useContext(RegisterSlot);
  const ref = useCallback((node: HTMLDivElement | null) => register(id, node), [id, register]);
  return <div ref={ref} hidden={hidden} className={`${styles.surface}${className ? ` ${className}` : ''}`} />;
}

/** Move the portal's host, never its React subtree. Stateful widgets and in-flight work keep their identity. */
export function DockedSurface({ slot, children }: { slot: SlotId; children: ReactNode }): React.ReactPortal | null {
  const target = useContext(Slots)[slot];
  const [host] = useState(() => {
    const element = document.createElement('div');
    element.className = styles.surface!;
    return element;
  });
  useLayoutEffect(() => {
    if (!target || target === host.parentElement) return;
    if (host.isConnected && target.isConnected && typeof target.moveBefore === 'function') target.moveBefore(host, null);
    else target.appendChild(host);
  }, [host, target]);
  useLayoutEffect(() => () => host.remove(), [host]);
  // Don't initialize widgets such as xterm before their host has a document.
  return target ? createPortal(children, host) : null;
}
