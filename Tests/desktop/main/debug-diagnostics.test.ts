import { describe, expect, it } from 'vitest';
import { DebugDiagnostics } from '../../../apps/desktop/src/main/debug-diagnostics.js';

describe('session diagnostics', () => {
  it('only records opt-in metadata and never changes the active safety state', () => {
    const diagnostics = new DebugDiagnostics('enforced');
    diagnostics.write({ event: 'runtime.started' });
    expect(diagnostics.control('start')).toMatchObject({ recording: true, traceSecurity: false, safety: 'enforced', events: [] });
    diagnostics.write({ event: 'authentication.reused', command: 'never-return', requestId: 'private' });
    expect(diagnostics.control('security-on').events).toEqual([]);
    diagnostics.write({ event: 'authentication.reused', level: 'info', text: 'secret', error: 'private', durationMs: 13 });
    const stopped = diagnostics.control('stop');
    diagnostics.write({ event: 'runtime.stopped' });
    expect(stopped.events).toEqual([{ time: expect.any(String), event: 'authentication.reused', level: 'info', durationMs: 13 }]);
    expect(diagnostics.control('security-off')).toMatchObject({ recording: false, traceSecurity: false, safety: 'enforced', events: stopped.events });
    expect(diagnostics.control('clear').events).toEqual([]);
  });

  it('bounds retention and rejects invalid event names', () => {
    const diagnostics = new DebugDiagnostics('unreviewed-launch');
    diagnostics.control('start');
    diagnostics.write({ event: 'raw text should not be copied' });
    for (let index = 0; index < 220; index += 1) diagnostics.write({ event: `model.request.${index}` });
    const result = diagnostics.control('status');
    expect(result.events).toHaveLength(200);
    expect(result.events[0]?.event).toBe('model.request.20');
    expect(result.safety).toBe('unreviewed-launch');
  });
});
