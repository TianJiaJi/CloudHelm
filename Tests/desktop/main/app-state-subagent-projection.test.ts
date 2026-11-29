import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '@cloudhelm/adapters';
import type { ModelProfileDraft, SubagentAgentRecord, TaskView } from '@cloudhelm/contracts';
import { AppState } from '../../../apps/desktop/src/main/app-state.js';

vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(`encrypted:${value}`),
  decryptString: (value: Buffer) => value.toString().slice('encrypted:'.length) } }));

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function setup(store = new SqliteStore(':memory:')) {
  const state = new AppState(store, () => {});
  cleanups.push(() => { state.close(); store.close(); });
  return { state, store };
}
const customProfile = (update: Partial<ModelProfileDraft> = {}): ModelProfileDraft => ({
  provider: 'cloudhelm-custom', modelId: 'model-one', baseUrl: 'http://localhost:1234/v1', apiKey: 'key-for-endpoint-one', ...update
});
function conversation(state: AppState): TaskView {
  state.saveProfile(customProfile());
  const profile = state.runtimeProfile();
  const task = state.createTask('Explain container health checks', [], profile.modelId, []);
  state.setTaskModel(task.id, profile);
  return task;
}

describe('subagent agent projections', () => {
  const agentRecord = (taskId: string, update: Partial<SubagentAgentRecord> = {}): SubagentAgentRecord => ({
    agentId: `sa-${'a'.repeat(36)}`, taskId, briefing: '调研部署方案', targetHostId: 'host-1',
    kind: 'research', status: 'running', createdAt: 10, ...update });

  it('mirrors ledger agents, caps the action ring and drops orphan or foreign events', () => {
    const { state } = setup(); const task = conversation(state);
    const agentId = `sa-${'a'.repeat(36)}`;
    // Actions for an agent the ledger has never seen stay out of the snapshot.
    state.record({ type: 'subagent-action', taskId: task.id,
      value: { agentId, taskId: task.id, kind: 'command', text: '孤立动作', createdAt: 1 } });
    expect(state.snapshot().subagentActions).toEqual({});
    state.record({ type: 'subagent-agent', taskId: task.id, value: agentRecord(task.id) });
    expect(state.snapshot().subagentAgents).toHaveLength(1);
    state.record({ type: 'subagent-agent', taskId: task.id, value: agentRecord('task-other') });
    state.record({ type: 'subagent-agent', taskId: 'task-other', value: agentRecord('task-other') });
    expect(state.snapshot().subagentAgents).toHaveLength(1);
    state.record({ type: 'subagent-agent', taskId: task.id,
      value: agentRecord(task.id, { status: 'needs_input', pendingQuestion: { question: '继续吗？', askedAt: 5 } }) });
    expect(state.subagentAgentNeedsInput(task.id, agentId)).toBe(true);
    for (let index = 0; index < 205; index += 1) state.record({ type: 'subagent-action', taskId: task.id,
      value: { agentId, taskId: task.id, kind: 'push', text: `动作 ${index}`, createdAt: index + 2 } });
    const ring = state.snapshot().subagentActions?.[agentId] ?? [];
    expect(ring).toHaveLength(200);
    expect(ring[0]?.text).toBe('动作 5');
    expect(ring.at(-1)?.text).toBe('动作 204');
    state.deleteTask(task.id);
    expect(state.snapshot().subagentAgents).toHaveLength(0);
    expect(state.snapshot().subagentActions).toEqual({});
  });

  it('interrupts live agents when the runtime stops and restores the ledger on restart', () => {
    const { state, store } = setup(); const task = conversation(state);
    const agentId = `sa-${'a'.repeat(36)}`;
    state.record({ type: 'subagent-agent', taskId: task.id, value: agentRecord(task.id) });
    state.record({ type: 'subagent-action', taskId: task.id,
      value: { agentId, taskId: task.id, kind: 'command', text: 'docker ps', createdAt: 1 } });
    expect(state.subagentAgentLive(task.id, agentId)).toBe(true);
    state.runtimeStopped();
    expect(state.subagentAgentLive(task.id, agentId)).toBe(false);
    expect(state.snapshot().subagentAgents?.[0]).toMatchObject({ status: 'interrupted' });
    const restarted = setup(store).state;
    expect(restarted.snapshot().subagentAgents?.[0]).toMatchObject({ status: 'interrupted' });
    expect(restarted.subagentAgentLive(task.id, agentId)).toBe(false);
    // The action ring is an in-memory mirror; replay lives in the session log.
    expect(restarted.snapshot().subagentActions).toEqual({});
  });
});
