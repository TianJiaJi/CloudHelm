export type DebugDiagnosticsAction = 'status' | 'start' | 'stop' | 'clear' | 'security-on' | 'security-off'
  | 'capture' | 'mark' | 'buffer-200' | 'buffer-500' | 'buffer-1000';
export interface DebugDiagnosticEntry {
  time: string;
  event: string;
  level: 'debug' | 'info' | 'error';
  durationMs?: number;
  taskId?: string;
  hostId?: string;
  operationId?: string;
  requestId?: string;
  errorCode?: string;
  status?: string;
  exitCode?: number;
  attempt?: number;
}
export interface DebugDiagnosticsView {
  recording: boolean;
  traceSecurity: boolean;
  safety: 'enforced' | 'unreviewed-launch';
  capacity: 200 | 500 | 1000;
  captureStartedAt?: string;
  events: DebugDiagnosticEntry[];
}
