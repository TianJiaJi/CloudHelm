import { createHash } from 'node:crypto';
import { validateKnowledgeDraft, type KnowledgeDraft, type KnowledgeFile } from '@cloudhelm/core';

/** Shared skill-proposal staging (W2b): the main agent's propose_skill and the
 * subagent tool funnel into the same reviewed pipeline — 48 published+pending
 * records, 3 pending per task, 24 h TTL, one digest per staging. The store is
 * a structural port so main keeps owning persistence (SqliteStore). */

export interface SkillProposalStore {
  get<T>(bucket: string, id: string): T | undefined;
  list<T>(bucket: string): T[];
  put(bucket: string, id: string, value: unknown): void;
  remove(bucket: string, id: string): void;
}

export const SKILL_PROPOSAL_BUCKET = 'knowledge-skill-records';
export const SKILL_PROPOSALS_MAX = 48;
export const SKILL_PROPOSALS_PER_TASK = 3;
export const SKILL_PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
const RECORD_VERSION = 1;
const ORIGIN_PATTERN = /^[\w:.-]{1,64}$/u;

export interface SkillProposalFields {
  id: string;
  description: string;
  body: string;
  files?: KnowledgeFile[];
  origin?: string;
  taskId: string;
  digest: string;
  expiresAt: number;
}
export type SkillProposalRecord =
  | (SkillProposalFields & { state: 'pending' | 'published'; version: number; source?: 'agent' | 'local' })
  | { state: 'rejected'; id: string; expiresAt: number };
export type PendingSkillProposal = SkillProposalFields & { state: 'pending'; version: number };

/** Stage one proposal: validates the draft (including attachments), enforces
 * the reserved-name, library-size and per-task pending limits, prunes expired
 * non-published records, then persists a pending record bound to the task. */
export function stageSkillProposal(store: SkillProposalStore, taskId: string, input: unknown,
  reserved: (id: string) => boolean, options?: { origin?: string; now?: number }): void {
  const now = options?.now ?? Date.now();
  const origin = options?.origin;
  if (origin !== undefined && (typeof origin !== 'string' || !ORIGIN_PATTERN.test(origin)))
    throw new Error('无效的技能草案来源');
  const value: KnowledgeDraft = validateKnowledgeDraft(input);
  if (reserved(value.id)) throw new Error('不能覆盖内置技能');
  for (const old of store.list<SkillProposalRecord>(SKILL_PROPOSAL_BUCKET)) {
    if (old.state !== 'published' && old.expiresAt <= now) store.remove(SKILL_PROPOSAL_BUCKET, old.id);
  }
  if (store.get<SkillProposalRecord>(SKILL_PROPOSAL_BUCKET, value.id)) throw new Error('技能名称已使用');
  const known = store.list<SkillProposalRecord>(SKILL_PROPOSAL_BUCKET);
  if (known.length >= SKILL_PROPOSALS_MAX
    || known.filter((entry) => entry.state === 'pending' && entry.taskId === taskId).length >= SKILL_PROPOSALS_PER_TASK)
    throw new Error('技能库或本对话的待审草案已达上限');
  const digest = createHash('sha256').update(JSON.stringify([taskId, value, RECORD_VERSION, now])).digest('hex');
  store.put(SKILL_PROPOSAL_BUCKET, value.id, { ...value, ...(origin !== undefined ? { origin } : {}),
    taskId, digest, version: RECORD_VERSION, expiresAt: now + SKILL_PROPOSAL_TTL_MS, state: 'pending' });
}

/** Pending proposals of still-alive tasks; expired or orphaned ones vanish. */
export function listSkillProposals(store: SkillProposalStore, taskExists: (taskId: string) => boolean,
  now = Date.now()): PendingSkillProposal[] {
  return store.list<SkillProposalRecord>(SKILL_PROPOSAL_BUCKET)
    .filter((item): item is PendingSkillProposal =>
      item.state === 'pending' && item.expiresAt > now && taskExists(item.taskId));
}

/** One exact decision per proposal: approve publishes verbatim, reject drops
 * the content and keeps only a tombstone until expiry. */
export function decideSkillProposal(store: SkillProposalStore, value: unknown,
  taskExists: (taskId: string) => boolean, now = Date.now()): void {
  if (!value || typeof value !== 'object') throw new Error('无效的草案决定');
  const input = value as Record<string, unknown>;
  if (typeof input.id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/u.test(input.id) || typeof input.taskId !== 'string'
    || typeof input.digest !== 'string' || !/^[\da-f]{64}$/u.test(input.digest) || typeof input.approve !== 'boolean')
    throw new Error('无效的草案决定');
  const current = store.get<SkillProposalRecord>(SKILL_PROPOSAL_BUCKET, input.id);
  if (current?.state !== 'pending' || current.taskId !== input.taskId || current.digest !== input.digest
    || current.expiresAt <= now || !taskExists(current.taskId)) throw new Error('技能草案已变化、已处理或已过期');
  store.put(SKILL_PROPOSAL_BUCKET, current.id, input.approve ? { ...current, state: 'published' }
    : { id: current.id, expiresAt: current.expiresAt, state: 'rejected' });
}
