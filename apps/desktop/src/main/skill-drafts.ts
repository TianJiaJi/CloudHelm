import { createHash, randomUUID } from 'node:crypto';
import { validateKnowledgeDraft } from '@cloudhelm/core';
import type { SkillDraftView, SkillSelection } from '@cloudhelm/contracts';
import type { SqliteStore } from '@cloudhelm/adapters';

export type SkillDraftStore = Pick<SqliteStore, 'get' | 'put' | 'list' | 'remove'>;
const BUCKET = 'knowledge-skill-records';
const TTL_MS = 24 * 60 * 60 * 1000;
const VERSION = 1;
type Stored = (SkillDraftView & { state: 'pending' | 'published'; version: number; source?: 'agent' | 'local' })
  | { state: 'rejected'; id: string; expiresAt: number };
type Published = SkillSelection & { description: string; body: string; source: 'agent' | 'local' };

export function stageSkillDraft(store: SkillDraftStore, taskId: string, input: unknown, reserved: (id: string) => boolean, now = Date.now()): void {
  const value = validateKnowledgeDraft(input);
  if (reserved(value.id)) throw new Error('不能覆盖内置技能');
  for (const old of store.list<Stored>(BUCKET)) {
    if (old.state !== 'published' && old.expiresAt <= now) store.remove(BUCKET, old.id);
  }
  if (store.get<Stored>(BUCKET, value.id)) throw new Error('技能名称已使用');
  const known = store.list<Stored>(BUCKET);
  if (known.length >= 48 || known.filter((entry) => entry.state === 'pending' && entry.taskId === taskId).length >= 3)
    throw new Error('技能库或本对话的待审草案已达上限');
  const digest = createHash('sha256').update(JSON.stringify([taskId, value.id, VERSION, value.description, value.body, now])).digest('hex');
  store.put(BUCKET, value.id, { ...value, taskId, digest, version: VERSION, expiresAt: now + TTL_MS, state: 'pending' } satisfies Stored);
}

export function listSkillDrafts(store: SkillDraftStore, taskExists: (taskId: string) => boolean, now = Date.now()): SkillDraftView[] {
  return store.list<Stored>(BUCKET).flatMap((item) => item.state === 'pending' && item.expiresAt > now && taskExists(item.taskId)
    ? [{ id: item.id, description: item.description, body: item.body, taskId: item.taskId, digest: item.digest, expiresAt: item.expiresAt }] : []);
}

export function decideSkillDraft(store: SkillDraftStore, value: unknown, taskExists: (taskId: string) => boolean, now = Date.now()): void {
  if (!value || typeof value !== 'object') throw new Error('无效的草案决定');
  const input = value as Record<string, unknown>;
  if (typeof input.id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/u.test(input.id) || typeof input.taskId !== 'string'
    || typeof input.digest !== 'string' || !/^[\da-f]{64}$/u.test(input.digest) || typeof input.approve !== 'boolean')
    throw new Error('无效的草案决定');
  const current = store.get<Stored>(BUCKET, input.id);
  if (current?.state !== 'pending' || current.taskId !== input.taskId || current.digest !== input.digest
    || current.expiresAt <= now || !taskExists(current.taskId)) throw new Error('技能草案已变化、已处理或已过期');
  store.put(BUCKET, current.id, input.approve ? { ...current, state: 'published' } satisfies Stored
    : { id: current.id, expiresAt: current.expiresAt, state: 'rejected' } satisfies Stored);
}

export function writePersonalSkill(store: SkillDraftStore, input: unknown, reserved: (id: string) => boolean, expected?: SkillSelection): void {
  const draft = validateKnowledgeDraft(input);
  if (reserved(draft.id)) throw new Error('内置技能不能覆盖');
  const current = store.get<Stored>(BUCKET, draft.id);
  if (expected ? current?.state !== 'published' || expected.id !== draft.id || expected.digest !== current.digest || expected.version !== current.version : !!current)
    throw new Error('技能名称已使用或内容已变化，请重新读取');
  if (!current && store.list<Stored>(BUCKET).length >= 48) throw new Error('技能库已达上限');
  const version = current?.state === 'published' ? current.version + 1 : VERSION;
  const digest = createHash('sha256').update(JSON.stringify([draft, version, randomUUID()])).digest('hex');
  store.put(BUCKET, draft.id, { ...draft, digest, version, state: 'published', expiresAt: 0,
    taskId: current?.state === 'published' ? current.taskId : '', source: current?.state === 'published' ? current.source ?? 'agent' : 'local' } satisfies Stored);
}

export function deletePersonalSkill(store: SkillDraftStore, expected: SkillSelection): void {
  const item = store.get<Stored>(BUCKET, expected.id);
  if (item?.state !== 'published' || item.digest !== expected.digest || item.version !== expected.version) throw new Error('技能已变化或不可删除');
  store.remove(BUCKET, expected.id);
}

export function publishedSkills(store: Pick<SkillDraftStore, 'list'>): Published[] {
  return store.list<Stored>(BUCKET).flatMap((item) => item.state === 'published'
    ? [{ id: item.id, version: item.version, digest: item.digest, description: item.description, body: item.body, source: item.source ?? 'agent' }] : []);
}
