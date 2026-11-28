/** Structured action event contract (spec v1.3 §12): one JSON line per action,
 * record-only, never intercepts. Credential-like fields are excluded structurally
 * before any value reaches a sink; a sink failure never affects the action. */

export type ToolActionName =
  | 'shell.acquire' | 'shell.exec' | 'shell.snapshot' | 'shell.send' | 'shell.wait' | 'shell.kill' | 'shell.destroy'
  | 'file.read' | 'file.ls' | 'file.mkdir' | 'file.write' | 'file.upload' | 'file.download' | 'file.delete'
  | 'credential-autofill' | 'job-finished' | 'terminal-idle-recycled' | 'terminal-limit-reached' | 'terminal-cleanup';

export interface ToolActionOutcome {
  status: string;
  exitCode?: number | null;
  failureKind?: string | null;
}

export interface ToolActionEvent {
  seq: number;
  ts: string;
  taskId: string;
  actor: 'ai';
  action: string;
  params: unknown;
  terminalId?: string;
  jobId?: string;
  label?: string;
  background?: boolean;
  identity?: string;
  hostId?: string;
  outcome: ToolActionOutcome;
  durationMs: number;
}

/** Credential fields never reach an event, a sink, or the model. */
export interface ActionEventSink {
  append(line: string): void;
}

const CREDENTIAL_KEY = /password|credential|secret|token|passphrase|api[-_]?key/iu;
const PARAMS_CHAR_LIMIT = 65_536;

function walk(value: unknown, depth: number, seen: Set<object>): unknown {
  if (depth > 16) return '[depth-limit]';
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1, seen));
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return '[non-plain]';
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (CREDENTIAL_KEY.test(key)) result[key] = '[redacted]';
      else result[key] = walk(item, depth + 1, seen);
    }
    return result;
  } finally { seen.delete(value); }
}

/** Full parameters minus credential-like fields; oversized payloads collapse to a marker. */
export function redactActionParams(value: unknown): unknown {
  const redacted = walk(value, 0, new Set());
  try {
    return JSON.stringify(redacted).length > PARAMS_CHAR_LIMIT ? { '[truncated]': true } : redacted;
  } catch {
    return { '[unserializable]': true };
  }
}
