import { describe, expect, it } from 'vitest';
import { SqliteStore } from '@cloudhelm/adapters';
import { SubagentRecords } from '../../../apps/desktop/src/main/subagent-records.js';

describe('subagent record recovery', () => {
    it('marks running work interrupted on restart without accepting a late or cross-task result', () => {
      const store = new SqliteStore(':memory:');
      try {
        const run = { id: 'a'.repeat(36), taskId: 'task-1', inputId: 'input-1', title: 'Compare evidence', status: 'running' as const, startedAt: 10 };
        const live = new SubagentRecords(store);
        expect(live.record(run)).toBe(true);
        const completed = { ...run, finishedAt: 20, status: 'completed' as const, result: 'Advice' };
        expect(live.record({ ...completed, taskId: 'task-other' })).toBe(false);
        const restored = new SubagentRecords(store);
        expect(restored.get(run.id)?.status).toBe('interrupted');
        expect(restored.record(completed)).toBe(false);
        expect(restored.get(run.id)?.result).toBeUndefined();
      } finally { store.close(); }
    });
});
