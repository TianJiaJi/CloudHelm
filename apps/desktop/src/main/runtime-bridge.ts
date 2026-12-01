import { runtimeCallTimeout } from './runtime-timeout.js';
import type { DiagnosticEvent } from '@cloudhelm/core';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { utilityProcess, type UtilityProcess } from 'electron';
import type { ModelPayloadRecord, RuntimeCall, RuntimeMessage } from '@cloudhelm/contracts/runtime';

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: ReturnType<typeof setTimeout>;
}

export class RuntimeBridge {
  private stopped = false;
  private closing = false;
  private readonly child: UtilityProcess;
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly onEvent: (event: Extract<RuntimeMessage, { event: unknown }>['event']) => void,
    private readonly readLog: (taskId: string, operationId: string, cursor: number) => import('@cloudhelm/contracts/runtime').LogPage,
    private readonly onStopped: () => void = () => {},
    private readonly diagnostic: (event: DiagnosticEvent) => void = () => {},
    private readonly replay: (record: ModelPayloadRecord) => void = () => {},
    private readonly requestBudget?: (command: unknown) => import('@cloudhelm/contracts').BudgetOutcome,
    private readonly commitOperation?: (operation: import('@cloudhelm/contracts').OperationView) => void,
    private readonly commitInput?: (value: import('@cloudhelm/contracts').StoredConversationInput) => void) {
    this.child = utilityProcess.fork(join(import.meta.dirname, 'runtime.js'), [], { serviceName: 'CloudHelm Agent and SSH runtime' });
    this.child.on('message', (message: RuntimeMessage) => this.receive(message));
    this.child.on('exit', () => {
      if (this.stopped) return;
      this.stopped = true;
      this.rejectPending();
      if (!this.closing) this.onStopped();
    });
  }

  async call<T = unknown>(call: RuntimeCall): Promise<T> {
    if (this.stopped || this.closing) throw new Error('AI 运行进程已停止，请重新打开 CloudHelm 并核验远端状态。');
    const id = randomUUID();
    const started = performance.now();
    const category = call.method === 'list-remote' || call.method.startsWith('manual-file-') || call.method === 'manual-sftp-upload' ? 'sftp'
      : call.method === 'connect' || call.method === 'disconnect' || call.method === 'test-host' ? 'ssh' : undefined;
    function metadata(level: 'info' | 'error', status: string): DiagnosticEvent {
      return { event: `${category ?? 'runtime'}.${call.method}`, level, status, requestId: id,
        durationMs: Math.round(performance.now() - started) };
    }
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        this.diagnostic({ ...metadata('error', 'timeout'), event: 'runtime.call-timeout' });
        reject(new Error('Runtime request timed out'));
      }, runtimeCallTimeout(call));
      this.pending.set(id, { resolve: (value) => {
        if (category) this.diagnostic(metadata('info', 'finished'));
        resolve(value as T);
      }, reject: (error) => {
        if (category) this.diagnostic(metadata('error', 'failed'));
        reject(error);
      }, timeout });
      try { this.child.postMessage({ id, call }); }
      catch {
        this.pending.delete(id);
        clearTimeout(timeout);
        reject(new Error('AI 运行进程不可用，请重新打开 CloudHelm 并核验远端状态。'));
      }
    });
  }

  private receive(message: RuntimeMessage): void {
    if (this.closing || this.stopped) return;
    if ('diagnostic' in message) { this.diagnostic(message.diagnostic); return; }
    if ('replay' in message) { this.replay(message.replay); return; }
    if ('budgetRequest' in message) {
      const query = message.budgetRequest;
      let result: import('@cloudhelm/contracts').BudgetOutcome;
      try { result = this.requestBudget?.(query.command) ?? { error: 'budget-unavailable' }; }
      catch { result = { error: 'budget-unavailable' }; }
      try { this.child.postMessage({ budgetResult: { id: query.id, ...result } }); }
      catch { /* A lost acknowledgment never refunds or replays a committed reservation. */ }
      return;
    }
    if ('commitInput' in message) {
      const { id, value } = message.commitInput;
      let committed = false;
      try { if (this.commitInput) { this.commitInput(value); committed = true; } } catch { /* No storage details in IPC. */ }
      try { this.child.postMessage({ inputCommitResult: { id, taskId: value.taskId, inputId: value.id, committed } }); }
      catch { /* Missing acknowledgement does not authorize delivery or replay. */ }
      return;
    }
    if ('commitOperation' in message) {
      const { id, value } = message.commitOperation;
      let committed = false;
      try { if (this.commitOperation) { this.commitOperation(value); committed = true; } } catch { /* No storage details in IPC. */ }
      try { this.child.postMessage({ operationCommitResult: { id, taskId: value.taskId, operationId: value.id, committed } }); }
      catch { /* Never retry dispatch or undo a committed record after losing the acknowledgment. */ }
      return;
    }
    if ('readLog' in message) {
      const query = message.readLog;
      try { this.child.postMessage({ logResult: { id: query.id, value: this.readLog(query.taskId, query.operationId, query.cursor) } }); }
      catch { this.child.postMessage({ logResult: { id: query.id, error: 'Log unavailable' } }); }
      return;
    }
    if ('event' in message) { this.onEvent(message.event); return; }
    if (!('id' in message)) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timeout);
    if ('error' in message && message.error) {
      const error = new Error(message.error) as Error & { hostFingerprint?: string };
      if (message.hostFingerprint) error.hostFingerprint = message.hostFingerprint;
      pending.reject(error);
    } else pending.resolve('result' in message ? message.result : undefined);
  }

  private rejectPending(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('Agent runtime stopped; remote command outcomes require verification'));
    }
    this.pending.clear();
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.rejectPending();
    if (!this.stopped) this.child.kill();
  }
}
