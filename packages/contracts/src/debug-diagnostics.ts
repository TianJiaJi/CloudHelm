export type DebugDiagnosticsAction = 'status' | 'start' | 'stop' | 'clear' | 'security-on' | 'security-off';
export interface DebugDiagnosticEntry {
  time: string;
  event: string;
  level: 'debug' | 'info' | 'error';
  durationMs?: number;
}
export interface DebugDiagnosticsView {
  recording: boolean;
  traceSecurity: boolean;
  safety: 'enforced' | 'unreviewed-launch';
  events: DebugDiagnosticEntry[];
}
