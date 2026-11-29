import type { SqliteStore } from '@cloudhelm/adapters';
import type { SubagentAgentRecord, SubagentAgentStatus } from '@cloudhelm/contracts';
import { redactOutput } from '@cloudhelm/core';

const BUCKET = 'subagent-agents';
const LIVE_STATUSES: readonly SubagentAgentStatus[] = ['running', 'needs_input', 'idle'];
const ALL_STATUSES: readonly SubagentAgentStatus[] =
  ['running', 'needs_input', 'idle', 'done', 'failed', 'recycled', 'killed', 'interrupted'];
const ERROR_MAX = 2000;

function isLive(status: SubagentAgentStatus): boolean {
  return LIVE_STATUSES.includes(status);
}

/** Durable projection of the worker's v1.5 subagent agent ledger: live agents
 * become interrupted on restart (their sessions are gone); terminal agents,
 * including committed receipts and persisted pending questions, are kept
 * verbatim so the card and delegate_wait adjudications stay auditable. */
export class SubagentAgentRecords {
  private readonly byId = new Map<string, SubagentAgentRecord>();
  constructor(private readonly store: Pick<SqliteStore, 'list' | 'put'>) {
    for (const value of store.list<SubagentAgentRecord>(BUCKET)) {
      if (typeof value?.agentId !== 'string' || typeof value.taskId !== 'string') continue;
      const restored = isLive(value.status) ? { ...value, status: 'interrupted' as const, finishedAt: Date.now() } : value;
      if (restored !== value) store.put(BUCKET, restored.agentId, restored);
      this.byId.set(restored.agentId, restored);
    }
  }
  get(agentId: string): SubagentAgentRecord | undefined { return this.byId.get(agentId); }
  snapshot(): SubagentAgentRecord[] { return [...this.byId.values()]; }
  /** Gate for the kill IPC: only live agents accept termination. */
  live(taskId: string, agentId: string): boolean {
    const value = this.get(agentId);
    return value?.taskId === taskId && isLive(value.status);
  }
  /** Gate for the answer IPC: only a pending question accepts adjudication. */
  needsInput(taskId: string, agentId: string): boolean {
    const value = this.get(agentId);
    return value?.taskId === taskId && value.status === 'needs_input';
  }
  forget(taskId: string): void { for (const [id, value] of this.byId) if (value.taskId === taskId) this.byId.delete(id); }
  interrupt(): void {
    for (const value of this.byId.values()) if (isLive(value.status)) this.record({ ...value, status: 'interrupted', finishedAt: Date.now() });
  }
  record(value: SubagentAgentRecord): boolean {
    if (!/^sa-[0-9a-f-]{36}$/u.test(value.agentId) || typeof value.taskId !== 'string' || !value.taskId
      || typeof value.briefing !== 'string' || !value.briefing.trim() || value.briefing.length > 8000
      || typeof value.targetHostId !== 'string' || (value.kind !== 'prepare' && value.kind !== 'research')
      || !ALL_STATUSES.includes(value.status) || !Number.isFinite(value.createdAt)) return false;
    if (value.status === 'done' && !value.receipt) return false;
    if (value.status === 'needs_input' && !value.pendingQuestion) return false;
    if (isLive(value.status) === Number.isFinite(value.finishedAt)) return false;
    const prior = this.byId.get(value.agentId);
    if (!prior) {
      if (value.status !== 'running') return false;
    } else {
      if (prior.taskId !== value.taskId || prior.briefing !== value.briefing || prior.kind !== value.kind
        || prior.targetHostId !== value.targetHostId || prior.createdAt !== value.createdAt) return false;
      if (!isLive(prior.status)) return false; // Terminal states are final; late updates are dropped.
    }
    const record: SubagentAgentRecord = { ...value,
      ...(value.error ? { error: redactOutput(value.error).slice(0, ERROR_MAX) } : {}) };
    this.store.put(BUCKET, record.agentId, record);
    this.byId.set(record.agentId, record);
    return true;
  }
}
