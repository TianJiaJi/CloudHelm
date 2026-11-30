import type { ActionEventSink, BusinessTool } from '@cloudhelm/core';
import type { ActionRecorder } from '@cloudhelm/application';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export type JobEventNotification =
  | { jobId: string; event: 'finished'; exitCode: number | null; durationMs: number }
  | { agentId: string; event: 'subagent finished' }
  | { agentId: string; event: 'subagent needs input' };

/** Append-only JSONL sink; I/O errors never propagate to the recorded action. */
export function createJsonlSink(path: string, onIoError?: (error: unknown) => void): ActionEventSink {
  const ready = mkdir(dirname(path), { recursive: true }).then(() => undefined, (error) => { onIoError?.(error); });
  return {
    append(line: string): void {
      void ready.then(() => appendFile(path, `${line}\n`, 'utf8')).catch((error: unknown) => { onIoError?.(error); });
    }
  };
}

/** Mandatory record-only hook (spec v1.3 §12): the single wrapper every AI tool
 * call passes through; nothing bypasses it and it never intercepts. Completed
 * background-job notifications ride along on the next tool result. */
export function withActionRecording(tools: BusinessTool[], options: {
  taskId: string;
  recorder: ActionRecorder;
  jobEvents: () => JobEventNotification[];
}): BusinessTool[] {
  const { taskId, recorder, jobEvents } = options;
  return tools.map((tool) => ({ ...tool, execute: async (id: string, args: never, signal?: AbortSignal) => {
    const startedAt = Date.now();
    const params = ['propose_skill', 'delegate_spawn', 'delegate_send', 'delegate_kill', 'delegate_wait', 'delegate_status'].includes(tool.name) ? { content: '[not recorded]' } : args;
    let result: Awaited<ReturnType<BusinessTool['execute']>>;
    try {
      result = await tool.execute(id, args, signal);
    } catch (error) {
      recorder.record({ taskId, action: tool.name, params,
        outcome: { status: 'threw', failureKind: error instanceof Error ? error.name : 'error' },
        durationMs: Date.now() - startedAt });
      throw error;
    }
    const pending = jobEvents();
    const details = result.details as { code?: unknown } | undefined;
    recorder.record({ taskId, action: tool.name, params,
      outcome: { status: result.isError === true ? 'error' : 'ok',
        failureKind: typeof details?.code === 'string' ? details.code : null },
      durationMs: Date.now() - startedAt });
    return pending.length ? attachJobEvents(result, pending) : result;
  } }));
}

function attachJobEvents(result: Awaited<ReturnType<BusinessTool['execute']>>, pending: JobEventNotification[]):
  Awaited<ReturnType<BusinessTool['execute']>> {
  const note = `[jobEvents] ${JSON.stringify(pending)}`;
  const structured = result.structuredContent;
  const merged = structured !== undefined && structured !== null && typeof structured === 'object' && !Array.isArray(structured)
    ? { ...(structured as Record<string, unknown>), jobEvents: pending }
    : structured;
  return { ...result, content: [...result.content, { type: 'text' as const, text: note }], structuredContent: merged };
}
