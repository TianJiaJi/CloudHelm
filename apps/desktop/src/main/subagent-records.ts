import type { SqliteStore } from '@cloudhelm/adapters';
import type { SubagentView } from '@cloudhelm/contracts';
import { redactOutput } from '@cloudhelm/core';

const BUCKET = 'subagent-runs';
export class SubagentRecords {
  private readonly byId = new Map<string, SubagentView>();
  constructor(private readonly store: Pick<SqliteStore, 'list' | 'put'>) {
    for (const value of store.list<SubagentView>(BUCKET)) {
      const restored = value.status === 'running' ? { ...value, status: 'interrupted' as const, finishedAt: Date.now() } : value;
      if (restored !== value) store.put(BUCKET, restored.id, restored);
      this.byId.set(restored.id, restored);
    }
  }
  get(id: string): SubagentView | undefined { return this.byId.get(id); }
  canStop(taskId: string, id: string): boolean {
    const value = this.get(id);
    return value?.taskId === taskId && value.status === 'running';
  }
  snapshot(): SubagentView[] { return [...this.byId.values()]; }
  forget(taskId: string): void { for (const [id, value] of this.byId) if (value.taskId === taskId) this.byId.delete(id); }
  interrupt(): void {
    for (const value of this.byId.values()) if (value.status === 'running') this.record({ ...value, status: 'interrupted', finishedAt: Date.now() });
  }
  record(value: SubagentView): boolean {
    if (!/^[0-9a-f-]{36}$/u.test(value.id) || !/^[\w-]{1,100}$/u.test(value.inputId)
      || typeof value.title !== 'string' || !value.title.trim() || value.title.length > 60 || redactOutput(value.title) !== value.title
      || !Number.isFinite(value.startedAt)) return false;
    const prior = this.byId.get(value.id);
    const running = value.status === 'running';
    if (running ? !!prior : prior?.status !== 'running' || prior.taskId !== value.taskId || prior.inputId !== value.inputId
      || prior.startedAt !== value.startedAt || prior.title !== value.title || !Number.isFinite(value.finishedAt)
      || !['completed', 'failed', 'stopped', 'interrupted'].includes(value.status)) return false;
    const result = value.status === 'completed' && typeof value.result === 'string' ? redactOutput(value.result).slice(0, 4800) : undefined;
    if (value.status === 'completed' && !result) return false;
    const record: SubagentView = { id: value.id, taskId: value.taskId, inputId: value.inputId, title: value.title,
      status: value.status, startedAt: value.startedAt, ...(running ? {} : { finishedAt: value.finishedAt }), ...(result && { result }) };
    this.store.put(BUCKET, record.id, record);
    this.byId.set(record.id, record);
    return true;
  }
}
