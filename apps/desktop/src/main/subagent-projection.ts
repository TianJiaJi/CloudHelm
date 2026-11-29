import type { SqliteStore } from '@cloudhelm/adapters';
import type { AppEvent, AppSnapshot } from '@cloudhelm/contracts';
import { SubagentRecords } from './subagent-records.js';
import { SubagentAgentRecords } from './subagent-agent-records.js';

/** Mirrored action ring per agent; sized for auditability, not replay. */
const SUBAGENT_ACTION_RING_MAX = 200;

export type SubagentProjectionEvent = Extract<AppEvent, { type: 'subagent-run' | 'subagent-agent' | 'subagent-action' }>;

/** All subagent projections of the application state: the legacy analysis
 * runs (until their retirement) and the v1.5 local agent ledger with its
 * in-memory action mirror. The ledgers stay the single authority; callers
 * only gate on task existence. */
export class SubagentProjection {
  private readonly legacy: SubagentRecords;
  private readonly agents: SubagentAgentRecords;
  /** Mirrored action ring per agent; complete originals stay only in the
   * per-agent session.jsonl, never in the snapshot. */
  private readonly actions: NonNullable<AppSnapshot['subagentActions']> = {};

  constructor(store: Pick<SqliteStore, 'list' | 'put'>) {
    this.legacy = new SubagentRecords(store);
    this.agents = new SubagentAgentRecords(store);
  }

  /** Returns false when the event misses its task or fails ledger validation. */
  record(event: SubagentProjectionEvent): boolean {
    switch (event.type) {
      case 'subagent-run':
        return event.value.taskId === event.taskId && this.legacy.record(event.value);
      case 'subagent-agent':
        return event.value.taskId === event.taskId && this.agents.record(event.value);
      case 'subagent-action': {
        if (event.value.taskId !== event.taskId || !this.agents.get(event.value.agentId)) return false;
        const ring = this.actions[event.value.agentId] ?? [];
        ring.push(event.value);
        if (ring.length > SUBAGENT_ACTION_RING_MAX) ring.splice(0, ring.length - SUBAGENT_ACTION_RING_MAX);
        this.actions[event.value.agentId] = ring;
        return true;
      }
    }
  }

  snapshot(): Pick<AppSnapshot, 'subagents' | 'subagentAgents' | 'subagentActions'> {
    const actions: NonNullable<AppSnapshot['subagentActions']> = {};
    for (const [agentId, ring] of Object.entries(this.actions)) actions[agentId] = [...ring];
    return { subagents: this.legacy.snapshot(), subagentAgents: this.agents.snapshot(), subagentActions: actions };
  }

  canStop(taskId: string, id: string): boolean { return this.legacy.canStop(taskId, id); }
  agentLive(taskId: string, agentId: string): boolean { return this.agents.live(taskId, agentId); }
  agentNeedsInput(taskId: string, agentId: string): boolean { return this.agents.needsInput(taskId, agentId); }
  forget(taskId: string): void {
    this.legacy.forget(taskId);
    for (const record of this.agents.snapshot()) if (record.taskId === taskId) delete this.actions[record.agentId];
    this.agents.forget(taskId);
  }
  interrupt(): void { this.legacy.interrupt(); this.agents.interrupt(); }
}
