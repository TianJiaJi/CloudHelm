import type { ActionRecorder } from '@cloudhelm/application';
import type { SessionEvent } from '@cloudhelm/core';

/** Mirrors the pi-mcp tool naming convention (mcp__<server>__<tool>); the same
 *  literal the session policy filters on. */
const MCP_TOOL_PREFIX = 'mcp__';

/** W4: direct main-agent MCP calls need their own actions.jsonl entries —
 *  subagent delegations already record through their session, and business
 *  tools through withActionRecording; mcp__* calls would otherwise be the only
 *  unrecorded actions. Records exactly one entry per completed call, paired by
 *  the observed start (whose args ride through the recorder's redaction:
 *  api_key etc. → [redacted]); an end without a start never double-records. */
export function createMcpActionRecorder(recorder: ActionRecorder, taskId: string): (event: SessionEvent) => void {
  const pendingArgs = new Map<string, unknown>();
  return (event) => {
    if (event.type === 'tool-start' && event.name.startsWith(MCP_TOOL_PREFIX)) pendingArgs.set(event.id, event.args);
    if (event.type === 'tool-end' && event.name.startsWith(MCP_TOOL_PREFIX)) {
      if (!pendingArgs.has(event.id)) return;
      const params = pendingArgs.get(event.id);
      pendingArgs.delete(event.id);
      recorder.record({ taskId, action: event.name, params: params ?? {},
        outcome: { status: event.isError ? 'error' : 'ok' }, durationMs: event.durationMs ?? 0 });
    }
  };
}

export function withMcpActionRecording(recorder: ActionRecorder, taskId: string,
  next: (event: SessionEvent) => void): (event: SessionEvent) => void {
  const record = createMcpActionRecorder(recorder, taskId);
  return (event) => { record(event); next(event); };
}
