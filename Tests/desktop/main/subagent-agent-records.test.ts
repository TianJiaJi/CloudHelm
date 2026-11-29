import { describe, expect, it } from 'vitest';
import { SqliteStore } from '@cloudhelm/adapters';
import type { SubagentAgentRecord } from '@cloudhelm/contracts';
import { SubagentAgentRecords } from '../../../apps/desktop/src/main/subagent-agent-records.js';

const record = (update: Partial<SubagentAgentRecord> = {}): SubagentAgentRecord => ({
  agentId: `sa-${'a'.repeat(36)}`, taskId: 'task-1', briefing: '调研部署方案', targetHostId: 'host-1',
  kind: 'research', status: 'running', createdAt: 10, ...update
});

describe('subagent agent ledger recovery', () => {
  it('marks live agents interrupted on restart and rejects cross-task or late updates', () => {
    const store = new SqliteStore(':memory:');
    try {
      const live = new SubagentAgentRecords(store);
      expect(live.record(record({ status: 'done', finishedAt: 20 }))).toBe(false); // first entry must be running
      expect(live.record(record())).toBe(true);
      expect(live.live('task-1', `sa-${'a'.repeat(36)}`)).toBe(true);
      expect(live.record(record({ taskId: 'task-other' }))).toBe(false);
      const restarted = new SubagentAgentRecords(store);
      const agentId = `sa-${'a'.repeat(36)}`;
      expect(restarted.get(agentId)?.status).toBe('interrupted');
      expect(restarted.get(agentId)?.finishedAt).toBeGreaterThan(0);
      expect(restarted.live('task-1', agentId)).toBe(false);
      expect(restarted.record(record({ status: 'done', finishedAt: 30,
        receipt: { kind: 'research', conclusion: '晚到的收据', evidence: [], alternatives: [], validity: 'late' } }))).toBe(false);
      expect(restarted.get(agentId)?.receipt).toBeUndefined();
    } finally { store.close(); }
  });

  it('keeps a committed receipt verbatim across restart and enforces status invariants', () => {
    const store = new SqliteStore(':memory:');
    try {
      const ledger = new SubagentAgentRecords(store);
      expect(ledger.record(record({ finishedAt: 20 }))).toBe(false); // live states carry no finishedAt
      expect(ledger.record(record())).toBe(true);
      expect(ledger.record(record({ status: 'needs_input', pendingQuestion: undefined }))).toBe(false);
      expect(ledger.record(record({ status: 'needs_input', finishedAt: 20, pendingQuestion: { question: '继续吗？', askedAt: 15 } }))).toBe(false);
      expect(ledger.record(record({ status: 'needs_input', pendingQuestion: { question: '继续吗？', options: ['继续', '停止'], askedAt: 15 } }))).toBe(true);
      expect(ledger.needsInput('task-1', `sa-${'a'.repeat(36)}`)).toBe(true);
      expect(ledger.record(record({ status: 'done', finishedAt: 20 }))).toBe(false); // done requires a receipt
      const receipt = { kind: 'research' as const, conclusion: '采用容器化方案', evidence: ['镜像已验证'], alternatives: ['裸机部署'], validity: '依据充分' };
      expect(ledger.record(record({ taskId: 'task-other', status: 'done', finishedAt: 20, receipt }))).toBe(false);
      expect(ledger.record(record({ status: 'done', finishedAt: 20, receipt }))).toBe(true);
      const restarted = new SubagentAgentRecords(store);
      expect(restarted.get(`sa-${'a'.repeat(36)}`)).toMatchObject({ status: 'done', receipt });
      expect(restarted.record(record({ status: 'running' }))).toBe(false); // terminal states are final
      const failed = new SubagentAgentRecords(store);
      const agentB = `sa-${'b'.repeat(36)}`;
      expect(failed.record(record({ agentId: agentB, kind: 'prepare', briefing: '准备配置', status: 'running' }))).toBe(true);
      expect(failed.record(record({ agentId: agentB, kind: 'prepare', briefing: '准备配置', status: 'failed',
        finishedAt: 20, error: 'x'.repeat(3000) }))).toBe(true);
      expect(failed.get(agentB)?.error?.length).toBeLessThanOrEqual(2000);
    } finally { store.close(); }
  });
});
