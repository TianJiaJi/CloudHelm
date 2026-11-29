type Mode = 'ssh' | 'agent';
const searches = new Map<Mode, () => void>();

export function registerHostTreeSearch(mode: Mode, focus: (() => void) | null): void {
  if (focus) searches.set(mode, focus); else searches.delete(mode);
}

/** Both sidebars stay mounted; direct the shortcut to the visible one only. */
export function focusHostTreeSearch(mode: Mode): void {
  searches.get(mode)?.();
}
