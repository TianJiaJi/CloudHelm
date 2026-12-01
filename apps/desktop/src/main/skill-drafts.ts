import { createHash, randomUUID } from 'node:crypto';
import type { SkillDraftInput, SkillDraftView, SkillSelection } from '@cloudhelm/contracts';
import { decideSkillProposal, listSkillProposals, SKILL_PROPOSAL_BUCKET, stageSkillProposal,
  type PendingSkillProposal, type SkillProposalRecord, type SkillProposalStore } from '@cloudhelm/application';
import { validateKnowledgeDraft } from '@cloudhelm/core';

export type SkillDraftStore = SkillProposalStore;
const VERSION = 1;

export type Stored = SkillProposalRecord;
type Published = SkillSelection & SkillDraftInput & { source: 'agent' | 'local' };

export function stageSkillDraft(store: SkillDraftStore, taskId: string, input: unknown,
  reserved: (id: string) => boolean, now: number = Date.now(), origin?: string): void {
  stageSkillProposal(store, taskId, input, reserved, { origin, now });
}

function draftView(item: PendingSkillProposal): SkillDraftView {
  return { id: item.id, description: item.description, body: item.body,
    ...invocationFlags(item), ...(item.files?.length ? { files: item.files } : {}), ...(item.origin ? { origin: item.origin } : {}),
    taskId: item.taskId, digest: item.digest, expiresAt: item.expiresAt };
}

export function listSkillDrafts(store: SkillDraftStore, taskExists: (taskId: string) => boolean, now = Date.now()): SkillDraftView[] {
  return listSkillProposals(store, taskExists, now).map(draftView);
}

export const decideSkillDraft = decideSkillProposal;

export function writePersonalSkill(store: SkillDraftStore, input: unknown, reserved: (id: string) => boolean, expected?: SkillSelection): void {
  const draft = validateKnowledgeDraft(input);
  if (reserved(draft.id)) throw new Error('内置技能不能覆盖');
  const current = store.get<Stored>(SKILL_PROPOSAL_BUCKET, draft.id);
  if (expected ? current?.state !== 'published' || expected.id !== draft.id || expected.digest !== current.digest || expected.version !== current.version : !!current)
    throw new Error('技能名称已使用或内容已变化，请重新读取');
  if (!current && store.list<Stored>(SKILL_PROPOSAL_BUCKET).length >= 48) throw new Error('技能库已达上限');
  const version = current?.state === 'published' ? current.version + 1 : VERSION;
  const digest = createHash('sha256').update(JSON.stringify([draft, version, randomUUID()])).digest('hex');
  store.put(SKILL_PROPOSAL_BUCKET, draft.id, { ...draft, digest, version, state: 'published', expiresAt: 0,
    taskId: current?.state === 'published' ? current.taskId : '', source: current?.state === 'published' ? current.source ?? 'agent' : 'local' } satisfies Stored);
}

export function deletePersonalSkill(store: SkillDraftStore, expected: SkillSelection): void {
  const item = store.get<Stored>(SKILL_PROPOSAL_BUCKET, expected.id);
  if (item?.state !== 'published' || item.digest !== expected.digest || item.version !== expected.version) throw new Error('技能已变化或不可删除');
  store.remove(SKILL_PROPOSAL_BUCKET, expected.id);
}

export function invocationFlags({ userInvocable, disableModelInvocation }: import('@cloudhelm/contracts').SkillInvocation) {
  return { ...(userInvocable === false ? { userInvocable: false } : {}),
    ...(disableModelInvocation === true ? { disableModelInvocation: true } : {}) };
}

export function publishedSkills(store: Pick<SkillDraftStore, 'list'>): Published[] {
  return store.list<Stored>(SKILL_PROPOSAL_BUCKET).flatMap((item) => item.state === 'published'
    ? [{ id: item.id, version: item.version, digest: item.digest, description: item.description, body: item.body,
      ...invocationFlags(item), ...(item.files?.length ? { files: item.files } : {}), source: item.source ?? 'agent' }] : []);
}
