import type { DebugDiagnosticEntry, DebugDiagnosticsAction, DebugDiagnosticsView } from '@cloudhelm/contracts';
import type { DiagnosticEvent } from '@cloudhelm/core';

const idFields = ['taskId', 'hostId', 'operationId', 'requestId'] as const;
const codeFields = ['errorCode', 'status'] as const;
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;
const code = /^[a-z][a-z0-9_.-]{0,63}$/iu;

const securityEvent = /^(?:review\.|approval\.|authentication\.|tool\.refused$|operation(?:\.|$)|input\.)/u;

/** Separate, in-memory support view. It never forwards raw event details, commands or complete payloads. */
export class DebugDiagnostics {
  private recording = false;
  private traceSecurity = false;
  private events: DebugDiagnosticEntry[] = [];
  private capacity: DebugDiagnosticsView['capacity'] = 200;
  private captureStartedAt?: string;

  constructor(private readonly safety: DebugDiagnosticsView['safety']) {}

  control(action: DebugDiagnosticsAction): DebugDiagnosticsView {
    switch (action) {
      case 'status': break;
      case 'start': this.recording = true; this.captureStartedAt ??= new Date().toISOString(); break;
      case 'capture':
        this.recording = true; this.events = []; this.captureStartedAt = new Date().toISOString();
        this.write({ event: 'capture.start', level: 'info' }); break;
      case 'mark': this.write({ event: 'capture.reproduction', level: 'info' }); break;
      case 'buffer-200': this.capacity = 200; break;
      case 'buffer-500': this.capacity = 500; break;
      case 'buffer-1000': this.capacity = 1000; break;
      case 'stop': this.recording = false; break;
      case 'clear': this.events = []; break;
      case 'security-on': this.traceSecurity = true; break;
      case 'security-off': this.traceSecurity = false; break;
      default: throw new Error('无效的诊断操作');
    }
    if (this.events.length > this.capacity) this.events = this.events.slice(-this.capacity);
    return { recording: this.recording, traceSecurity: this.traceSecurity, safety: this.safety,
      capacity: this.capacity, captureStartedAt: this.captureStartedAt, events: this.events.slice() };
  }

  write(event: DiagnosticEvent): void {
    if (!this.recording || !/^[a-z][a-z0-9_.-]{1,80}$/u.test(event.event) || !this.traceSecurity && securityEvent.test(event.event)) return;
    const row: DebugDiagnosticEntry = { time: new Date().toISOString(), event: event.event,
      level: event.level === 'error' || event.level === 'info' ? event.level : 'debug' };
    for (const key of idFields) if (typeof event[key] === 'string' && uuid.test(event[key])) row[key] = event[key];
    for (const key of codeFields) if (typeof event[key] === 'string' && code.test(event[key])) row[key] = event[key];
    for (const key of ['durationMs', 'exitCode', 'attempt'] as const) {
      if (typeof event[key] === 'number' && Number.isFinite(event[key])) row[key] = event[key];
    }
    this.events.push(row);
    if (this.events.length > this.capacity) this.events.shift();
  }
}
