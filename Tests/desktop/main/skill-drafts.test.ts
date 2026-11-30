import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '@cloudhelm/adapters';
import { decideSkillDraft, deletePersonalSkill, listSkillDrafts, stageSkillDraft, writePersonalSkill } from '../../../apps/desktop/src/main/skill-drafts.js';
import { isBundledSkill, listSkills, readSkill, resolveSelectedSkills, setSkillEnabled } from '../../../apps/desktop/src/main/skill-settings.js';

let store: SqliteStore;
const task = 'task-1';
const draft = { id: 'checklist', description: 'Check rollout evidence', body: '# Checklist\nVerify evidence against expectations.' };
const exists = (id: string): boolean => id === task;
beforeEach(() => { store = new SqliteStore(':memory:'); });
afterEach(() => store.close());

describe('AI skills publication', () => {
  it('supports personal creation, version-bound changes and deletion, revoking staged disclosure', () => {
    writePersonalSkill(store, draft, isBundledSkill);
    const original = listSkills(store).find(({ id }) => id === draft.id)!;
    const pending = resolveSelectedSkills(store, [original]);
    expect(original.source).toBe('local');
    expect(pending?.current()).toBe(true);
    writePersonalSkill(store, { ...draft, body: 'Updated checklist' }, isBundledSkill, original);
    expect(pending?.current()).toBe(false);
    expect(() => deletePersonalSkill(store, original)).toThrow('已变化');
    const next = listSkills(store).find(({ id }) => id === draft.id)!;
    expect(next.version).toBe(original.version + 1);
    expect(resolveSelectedSkills(store, [next])?.context).toContain('checklist');
    expect(resolveSelectedSkills(store, [next])?.context).toContain('read_skill');
    deletePersonalSkill(store, next);
    expect(listSkills(store).some(({ id }) => id === draft.id)).toBe(false);
  });
  it('keeps drafts out of chat until a single exact approval, then preserves ordinary selection controls', () => {
    stageSkillDraft(store, task, draft, isBundledSkill);
    const [record] = listSkillDrafts(store, exists);
    expect(record).toMatchObject(draft);
    expect(listSkills(store).find(({ id }) => id === draft.id)).toBeUndefined();
    const selection = { id: draft.id, version: 1, digest: record!.digest };
    expect(() => resolveSelectedSkills(store, [selection])).toThrow('版本变化');
    expect(() => decideSkillDraft(store, { ...record, taskId: 'other', approve: true }, exists)).toThrow('已变化');
    expect(() => decideSkillDraft(store, { ...record, digest: '0'.repeat(64), approve: true }, exists)).toThrow('已变化');
    decideSkillDraft(store, { ...record, approve: true }, exists);
    expect(() => decideSkillDraft(store, { ...record, approve: true }, exists)).toThrow('已处理');
    expect(listSkills(store)).toContainEqual({ ...selection, description: draft.description, source: 'agent', enabled: true });
    expect(resolveSelectedSkills(store, [selection])?.context).toContain('checklist');
    expect(resolveSelectedSkills(store, [selection])?.context).not.toContain('Verify evidence');
    expect(() => stageSkillDraft(store, task, draft, isBundledSkill)).toThrow('已使用');
    setSkillEnabled(store, selection, false);
    expect(() => resolveSelectedSkills(store, [selection])).toThrow('已停用');
  });

  it('carries attachments and provenance from staging through review to publication', () => {
    const files = [{ path: 'scripts/run.py', content: 'print("ok")' }];
    stageSkillDraft(store, task, { ...draft, id: 'with-files', files }, isBundledSkill, 1, 'subagent:agent-7');
    const [record] = listSkillDrafts(store, exists, 2);
    expect(record).toMatchObject({ id: 'with-files', origin: 'subagent:agent-7' });
    expect(record!.files).toEqual(files);
    decideSkillDraft(store, { ...record, approve: true }, exists, 2);
    const document = readSkill(store, { id: 'with-files', version: 1, digest: record!.digest });
    expect(document.files).toEqual(files);
  });

  it('rejects unknown provenance labels at staging time', () => {
    expect(() => stageSkillDraft(store, task, draft, isBundledSkill, 1, 'bad origin!')).toThrow('无效的技能草案来源');
    expect(listSkillDrafts(store, exists, 2)).toEqual([]);
  });

  it('rejects secrets, path names, built-in collisions, expired approvals and removed tasks', () => {
    expect(() => stageSkillDraft(store, task, { ...draft, body: 'password=secret' }, isBundledSkill)).toThrow('疑似凭据');
    expect(() => stageSkillDraft(store, task, { ...draft, id: '../checklist' }, isBundledSkill)).toThrow('有效名称');
    expect(() => stageSkillDraft(store, task, { ...draft, id: 'change-safety' }, isBundledSkill)).toThrow('不能覆盖内置');
    stageSkillDraft(store, task, draft, isBundledSkill, 1);
    const [record] = listSkillDrafts(store, exists, 2);
    expect(() => decideSkillDraft(store, { ...record, approve: true }, () => false, 2)).toThrow('已变化');
    expect(() => decideSkillDraft(store, { ...record, approve: true }, exists, record!.expiresAt)).toThrow('已过期');
    decideSkillDraft(store, { ...record, approve: false }, exists, 2);
    expect(listSkillDrafts(store, exists, 3)).toEqual([]);
    expect(JSON.stringify(store.list('knowledge-skill-records'))).not.toContain(draft.body);
  });
});
