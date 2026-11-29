import type { DebugDiagnosticEntry, DebugDiagnosticsAction, DebugDiagnosticsView } from '@cloudhelm/contracts';
import type { DiagnosticEvent } from '@cloudhelm/core';

const securityEvent = /^(?:review\.|approval\.|authentication\.|tool\.refused$|operation(?:\.|$)|input\.)/u;

/** Separate, in-memory support view. It never forwards raw event details, commands or complete payloads. */
export class DebugDiagnostics {
  private recording = false;
  private traceSecurity = false;
  private events: DebugDiagnosticEntry[] = [];

  constructor(private readonly safety: DebugDiagnosticsView['safety']) {}

  control(action: DebugDiagnosticsAction): DebugDiagnosticsView {
    switch (action) {
      case 'status': break;
      case 'start': this.recording = true; break;
      case 'stop': this.recording = false; break;
      case 'clear': this.events = []; break;
      case 'security-on': this.traceSecurity = true; break;
      case 'security-off': this.traceSecurity = false; break;
      default: throw new Error('无效的诊断操作');
    }
    return { recording: this.recording, traceSecurity: this.traceSecurity, safety: this.safety, events: this.events.slice() };
  }

  write(event: DiagnosticEvent): void {
    if (!this.recording || !/^[a-z][a-z0-9_.-]{1,80}$/u.test(event.event) || !this.traceSecurity && securityEvent.test(event.event)) return;
    this.events.push({ time: new Date().toISOString(), event: event.event,
      level: event.level === 'error' || event.level === 'info' ? event.level : 'debug',
      ...(typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}) });
    if (this.events.length > 200) this.events.shift();
  }
}
