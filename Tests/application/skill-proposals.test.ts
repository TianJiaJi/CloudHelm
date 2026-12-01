import { describe, expect, it } from 'vitest';
import {
  SKILL_PROPOSALS_MAX, SKILL_PROPOSALS_PER_TASK, SKILL_PROPOSAL_TTL_MS, decideSkillProposal,
  listSkillProposals, stageSkillProposal, type SkillProposalRecord, type SkillProposalStore
} from '../../packages/application/src/skill-proposals.js';

class MemoryStore implements SkillProposalStore {
  private readonly map = new Map<string, unknown>();
  get<T>(bucket: string, id: string): T | undefined { return this.map.get(`${bucket}:${id}`) as T | undefined; }
  list<T>(bucket: string): T[] { return [...this.map.entries()].filter(([key]) => key.startsWith(`${bucket}:`)).map(([, value]) => value as T); }
  put(bucket: string, id: string, value: unknown): void { this.map.set(`${bucket}:${id}`, value); }
  remove(bucket: string, id: string): void { this.map.delete(`${bucket}:${id}`); }
}

const draft = { id: 'deploy-checks', description: 'Check rollout evidence', body: '# Checklist\nVerify evidence.' };
const files = [{ path: 'scripts/run.py', content: 'print("ok")\n' }];
const exists = (taskId: string): boolean => taskId === 'task-1';

describe('skill proposal staging', () => {
  it('stages attachments with provenance and round-trips them through listing', () => {
    const store = new MemoryStore();
    stageSkillProposal(store, 'task-1', { ...draft, files }, () => false, { origin: 'subagent:agent-7', now: 1000 });
    const [record] = listSkillProposals(store, exists, 2000);
    expect(record).toMatchObject({ id: 'deploy-checks', taskId: 'task-1', state: 'pending', origin: 'subagent:agent-7' });
    expect(record!.files).toEqual(files);
    expect(record!.digest).toMatch(/^[\da-f]{64}$/u);
    expect(record!.expiresAt).toBe(1000 + SKILL_PROPOSAL_TTL_MS);
  });

  it('rejects malformed provenance labels', () => {
    const store = new MemoryStore();
    expect(() => stageSkillProposal(store, 'task-1', draft, () => false, { origin: '' })).toThrow('无效的技能草案来源');
    expect(() => stageSkillProposal(store, 'task-1', draft, () => false, { origin: 'bad origin!' })).toThrow('无效的技能草案来源');
    expect(() => stageSkillProposal(store, 'task-1', draft, () => false, { origin: 'x'.repeat(65) })).toThrow('无效的技能草案来源');
    stageSkillProposal(store, 'task-1', draft, () => false, { origin: 'main' });
    expect(listSkillProposals(store, exists)).toHaveLength(1);
  });

  it('validates attachment drafts before staging', () => {
    const store = new MemoryStore();
    expect(() => stageSkillProposal(store, 'task-1', { ...draft, files: [] }, () => false)).toThrow('附属文件');
    expect(() => stageSkillProposal(store, 'task-1', { ...draft, files: [{ path: '../escape', content: 'x' }] }, () => false)).toThrow('附属文件路径无效');
  });

  it('enforces reserved names, duplicate ids and the per-task pending cap', () => {
    const store = new MemoryStore();
    expect(() => stageSkillProposal(store, 'task-1', { ...draft, id: 'change-safety' }, () => true)).toThrow('不能覆盖内置技能');
    stageSkillProposal(store, 'task-1', draft, () => false, { now: 1000 });
    expect(() => stageSkillProposal(store, 'task-2', { ...draft }, () => false, { now: 1100 })).toThrow('已使用');
    for (let index = 0; index + 1 < SKILL_PROPOSALS_PER_TASK; index += 1) {
      stageSkillProposal(store, 'task-1', { ...draft, id: `check-${index}` }, () => false, { now: 1200 + index });
    }
    expect(() => stageSkillProposal(store, 'task-1', { ...draft, id: 'check-next' }, () => false, { now: 2000 })).toThrow('上限');
    stageSkillProposal(store, 'task-2', { ...draft, id: 'other-task' }, () => false, { now: 2000 });
    expect(listSkillProposals(store, () => true, 2000)).toHaveLength(SKILL_PROPOSALS_PER_TASK + 1);
  });

  it('enforces the library-wide record cap across published and pending entries', () => {
    const store = new MemoryStore();
    for (let index = 0; index < SKILL_PROPOSALS_MAX - 1; index += 1) {
      store.put('knowledge-skill-records', `bulk-${index}`, { state: 'published', id: `bulk-${index}` } satisfies Partial<SkillProposalRecord>);
    }
    stageSkillProposal(store, 'task-1', draft, () => false);
    expect(() => stageSkillProposal(store, 'task-2', { ...draft, id: 'one-too-many' }, () => false)).toThrow('上限');
  });

  it('drops expired pending records from listing and refuses late decisions', () => {
    const store = new MemoryStore();
    stageSkillProposal(store, 'task-1', draft, () => false, { now: 1000 });
    const [record] = listSkillProposals(store, exists, 1000 + SKILL_PROPOSAL_TTL_MS - 1);
    expect(record).toBeDefined();
    expect(listSkillProposals(store, exists, 1000 + SKILL_PROPOSAL_TTL_MS + 1)).toEqual([]);
    expect(() => decideSkillProposal(store, { ...record, approve: true }, exists, 1000 + SKILL_PROPOSAL_TTL_MS + 1)).toThrow('已过期');
  });
});

describe('skill proposal decisions', () => {
  it('publishes verbatim on one exact approval and locks the record afterwards', () => {
    const store = new MemoryStore();
    stageSkillProposal(store, 'task-1', { ...draft, files }, () => false, { origin: 'main', now: 1000 });
    const [record] = listSkillProposals(store, exists, 2000);
    expect(() => decideSkillProposal(store, { ...record, digest: '0'.repeat(64), approve: true }, exists, 2000)).toThrow('已变化');
    expect(() => decideSkillProposal(store, { ...record, taskId: 'task-2', approve: true }, exists, 2000)).toThrow('已变化');
    decideSkillProposal(store, { ...record, approve: true }, exists, 2000);
    expect(() => decideSkillProposal(store, { ...record, approve: true }, exists, 2000)).toThrow('已变化');
    const published = store.get<SkillProposalRecord>('knowledge-skill-records', draft.id);
    expect(published).toMatchObject({ state: 'published', origin: 'main', taskId: 'task-1' });
    expect((published as { files?: typeof files }).files).toEqual(files);
  });

  it('rejects while dropping the content, leaving only a short-lived tombstone', () => {
    const store = new MemoryStore();
    stageSkillProposal(store, 'task-1', draft, () => false, { now: 1000 });
    const [record] = listSkillProposals(store, exists, 2000);
    decideSkillProposal(store, { ...record, approve: false }, exists, 2000);
    expect(listSkillProposals(store, exists, 2000)).toEqual([]);
    const tombstone = store.get<SkillProposalRecord>('knowledge-skill-records', draft.id);
    expect(tombstone).toMatchObject({ state: 'rejected', id: draft.id });
    expect(JSON.stringify(tombstone)).not.toContain(draft.body);
  });

  it('refuses decisions for unknown or dead tasks', () => {
    const store = new MemoryStore();
    stageSkillProposal(store, 'task-1', draft, () => false, { now: 1000 });
    const [record] = listSkillProposals(store, exists, 2000);
    expect(() => decideSkillProposal(store, { ...record, approve: true }, () => false, 2000)).toThrow('已变化');
    expect(() => decideSkillProposal(store, 'nonsense', exists, 2000)).toThrow('无效的草案决定');
  });
});
