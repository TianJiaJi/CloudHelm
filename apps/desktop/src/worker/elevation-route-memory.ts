import type { ElevationRoute } from './privileged-access.js';

/** Task-local preference only. No authentication material, approval or execution permit. */
export class ElevationRouteMemory {
  private readonly selected = new Map<string, string>();
  private epoch = 0;

  get revision(): number { return this.epoch; }

  invalidate(): void {
    this.epoch++;
    this.selected.clear();
  }

  async choose(hostId: string, currentBinding: () => string | undefined,
    ask: () => Promise<ElevationRoute | null>, signal?: AbortSignal): Promise<ElevationRoute | null> {
    signal?.throwIfAborted();
    const epoch = this.epoch;
    const binding = currentBinding();
    if (binding !== undefined && this.selected.get(hostId) === binding) return 'su';
    this.selected.delete(hostId);
    const route = await ask();
    signal?.throwIfAborted();
    if (this.epoch !== epoch || currentBinding() !== binding) throw new Error('Elevation route scope changed');
    if (route === 'su' && binding !== undefined) this.selected.set(hostId, binding);
    return route;
  }
}
