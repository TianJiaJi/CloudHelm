import { describe, expect, it, vi } from 'vitest';
import { ElevationRouteMemory } from '../../../apps/desktop/src/worker/elevation-route-memory.js';
import type { ElevationRoute } from '../../../apps/desktop/src/worker/privileged-access.js';

describe('su route preference', () => {
  it('only retains a user-selected su in the same binding, task and host', async () => {
    const task = new ElevationRouteMemory(), otherTask = new ElevationRouteMemory();
    const ask = vi.fn(async () => 'su' as const);
    let binding = 'before';
    const current = () => binding;
    expect(await task.choose('host', current, ask)).toBe('su');
    expect(await task.choose('host', current, ask)).toBe('su');
    expect(ask).toHaveBeenCalledOnce();
    expect(await task.choose('other-host', current, ask)).toBe('su');
    expect(await otherTask.choose('host', current, ask)).toBe('su');
    binding = 'after';
    expect(await task.choose('host', current, ask)).toBe('su');
    task.invalidate();
    expect(await task.choose('host', current, ask)).toBe('su');
    expect(ask).toHaveBeenCalledTimes(5);
  });

  it('does not cache sudo, cancellation or a choice without a trusted scope', async () => {
    const task = new ElevationRouteMemory();
    const ask = vi.fn(async (): Promise<ElevationRoute | null> => 'su')
      .mockResolvedValueOnce('sudo').mockResolvedValueOnce(null);
    expect(await task.choose('host', () => 'known', ask)).toBe('sudo');
    expect(await task.choose('host', () => 'known', ask)).toBeNull();
    expect(await task.choose('host', () => undefined, ask)).toBe('su');
    expect(await task.choose('host', () => undefined, ask)).toBe('su');
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('rejects an in-flight answer after withdrawal or abort without remembering it', async () => {
    const task = new ElevationRouteMemory();
    let answer!: (route: ElevationRoute) => void;
    const current = () => 'known';
    const old = task.choose('host', current, () => new Promise((resolve) => { answer = resolve; }));
    task.invalidate(); answer('su');
    await expect(old).rejects.toThrow('scope changed');
    const abort = new AbortController();
    await expect(task.choose('host', current, async () => { abort.abort(); return 'su'; }, abort.signal)).rejects.toThrow();
    const ask = vi.fn(async () => 'su' as const);
    await expect(task.choose('host', current, ask)).resolves.toBe('su');
    expect(ask).toHaveBeenCalledOnce();
  });
});
