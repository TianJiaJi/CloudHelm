import type { ActionEventSink, ToolActionEvent } from '@cloudhelm/core';
import { redactActionParams } from '@cloudhelm/core';

export type ToolActionRecordInput = Omit<ToolActionEvent, 'seq' | 'ts' | 'params' | 'actor'> & { params?: unknown };

/** Record-only funnel (spec v1.3 §12): assigns seq/ts, redacts params, appends one
 * JSON line per action. Sink failures surface through `onSinkError` and never
 * change an action's outcome; events stay queryable until the task ends. */
export class ActionRecorder {
  private sequence = 0;
  private readonly events: ToolActionEvent[] = [];

  constructor(private readonly sink?: ActionEventSink, private readonly onSinkError?: (error: unknown) => void,
    private readonly retention = 4096) {}

  record(input: ToolActionRecordInput): ToolActionEvent {
    const event: ToolActionEvent = { ...input, actor: 'ai', seq: ++this.sequence, ts: new Date().toISOString(),
      params: redactActionParams(input.params) };
    this.events.push(event);
    if (this.events.length > this.retention) this.events.splice(0, this.events.length - this.retention);
    if (this.sink) {
      try { this.sink.append(JSON.stringify(event)); }
      catch (error) { this.onSinkError?.(error); }
    }
    return event;
  }

  query(filter?: { action?: string; jobId?: string; terminalId?: string; sinceSeq?: number; limit?: number }): ToolActionEvent[] {
    let selected = this.events;
    if (filter?.action) selected = selected.filter((event) => event.action === filter.action);
    if (filter?.jobId) selected = selected.filter((event) => event.jobId === filter.jobId);
    if (filter?.terminalId) selected = selected.filter((event) => event.terminalId === filter.terminalId);
    if (typeof filter?.sinceSeq === 'number') selected = selected.filter((event) => event.seq > filter.sinceSeq!);
    return selected.slice(-(filter?.limit ?? 200));
  }

  get lastSeq(): number { return this.sequence; }
}
