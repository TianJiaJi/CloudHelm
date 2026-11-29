import type { AppSnapshot, ClarificationRequest, HostView, OperationView, TaskView, TerminalViewState } from '@cloudhelm/contracts';
import type { RuntimeMessage } from '@cloudhelm/contracts/runtime';
import { recoverOperation } from './operation-recovery.js';

export function interruptRuntimeStreams(input: Pick<AppSnapshot, 'reasoningProgress' | 'textProgress' | 'execution' | 'contextUsage' | 'contextCompaction'>): void {
  for (const value of Object.values(input.reasoningProgress ?? {})) value.reasoning = { ...value.reasoning, status: 'interrupted' };
  // Preserve partial observations in the runtime projection, not as complete transcript entries.
  for (const [id, value] of Object.entries(input.textProgress ?? {})) input.textProgress![id] = { ...value, status: 'interrupted' };
  for (const [id, value] of Object.entries(input.execution ?? {})) input.execution![id] = {
    model: 'idle', remote: value.remote === 'idle' ? 'idle' : 'unknown', stopping: false, canStop: false
  };
  for (const key of ['contextUsage', 'contextCompaction'] as const) {
    const records = input[key];
    if (records) for (const id of Object.keys(records)) delete records[id];
  }
}

/** Project runtime loss without resuming work or claiming a remote process stopped. */
export function projectRuntimeStop(input: {
  hosts: Iterable<HostView>;
  terminals: Iterable<TerminalViewState>;
  operations: Iterable<OperationView>;
  tasks: Iterable<TaskView>;
  clarifications: Iterable<ClarificationRequest>;
  disconnect(id: string): void;
  record(event: Extract<RuntimeMessage, { event: unknown }>['event']): void;
}): void {
  for (const host of input.hosts) if (host.status === 'connected' || host.status === 'connecting') input.disconnect(host.id);
  for (const terminal of input.terminals) input.record({ type: 'terminal-state', terminalId: terminal.id,
    hostId: terminal.hostId, taskId: terminal.taskId, state: 'closed' });
  for (const operation of input.operations) if (operation.executionJob || ['proposed', 'running', 'approved'].includes(operation.status)) {
    input.record({ type: 'operation', value: recoverOperation(operation, '运行进程退出，远端结果待核验。') });
  }
  for (const task of input.tasks) if (task.session && ['running', 'waiting-review', 'human-control', 'paused'].includes(task.status)) {
    input.record({ type: 'task-status', taskId: task.id, status: 'recovering', summary: '运行进程已停止，请重新打开 CloudHelm 后核验远端状态。' });
  }
  for (const request of input.clarifications) if (request.status === 'pending') {
    input.record({ type: 'clarification', value: { ...request, status: 'expired' } });
    input.record({ type: 'task-status', taskId: request.taskId, status: 'paused', summary: '运行进程已退出，旧问题已失效。请重新发送需求。' });
  }
}
