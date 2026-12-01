import type { SqliteStore } from '@cloudhelm/adapters';
import type { ModelChoice } from '@cloudhelm/contracts';
import type { RuntimeProfile } from '@cloudhelm/contracts/runtime';

/** Settings-driven subagent model selection (v1.5 P10). Absent selection
 * inherits the conversation model; a saved selection carries its own
 * credentialRevision snapshot so a later key/address rotation of the provider
 * surfaces as an explicit re-confirmation instead of silently repointing the
 * subagent at a different billing account. */
export interface SubagentModelSelection extends ModelChoice { baseUrl?: string }
interface SubagentModelRecord extends SubagentModelSelection { credentialRevision: string }
/** Resolves a catalog-validated, key-backed profile; plainRuntimeProfile in AppState. */
export type SubagentProfileResolver = (selection: ModelChoice & { baseUrl?: string }) => RuntimeProfile;

export function readSubagentModelSelection(store: SqliteStore): SubagentModelSelection | undefined {
  const record = store.get<SubagentModelRecord>('settings', 'subagent-model');
  if (!record || typeof record.provider !== 'string' || typeof record.modelId !== 'string') return undefined;
  return { provider: record.provider, modelId: record.modelId, ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}) };
}

export function saveSubagentModelSelection(store: SqliteStore, resolve: SubagentProfileResolver,
  selection: SubagentModelSelection | null): void {
  if (selection === null) {
    store.remove('settings', 'subagent-model');
    return;
  }
  if (!selection || typeof selection !== 'object' || typeof selection.provider !== 'string'
    || typeof selection.modelId !== 'string' || (selection.baseUrl !== undefined && typeof selection.baseUrl !== 'string')) {
    throw new Error('子代理模型选择无效');
  }
  // Resolver rejects unknown providers/models and missing keys before anything is stored.
  const profile = resolve(selection);
  if (!profile.credentialRevision) throw new Error('子代理模型缺少独立的凭据绑定，请重新保存。');
  store.put('settings', 'subagent-model', { provider: profile.provider, modelId: profile.modelId,
    ...(profile.baseUrl ? { baseUrl: profile.baseUrl } : {}), credentialRevision: profile.credentialRevision });
}

function configuredRecord(store: SqliteStore, resolve: SubagentProfileResolver): { profile: RuntimeProfile } | undefined {
  const selection = readSubagentModelSelection(store);
  if (!selection) return undefined;
  const record = store.get<SubagentModelRecord>('settings', 'subagent-model');
  const profile = resolve(selection);
  if (profile.credentialRevision !== record?.credentialRevision) {
    throw new Error('子代理模型绑定的凭据或地址已变更，请在设置的子代理模型段重新保存，或清除选择以继承对话模型。');
  }
  return { profile };
}

/** Per-task subagent profile; falls back to the conversation profile (inherit). */
export function resolveSubagentProfile(store: SqliteStore, resolve: SubagentProfileResolver,
  current: RuntimeProfile): RuntimeProfile {
  return configuredRecord(store, resolve)?.profile ?? current;
}

/** Configured override only, for live pushes; undefined means inherit. */
export function subagentConfiguredProfile(store: SqliteStore, resolve: SubagentProfileResolver): RuntimeProfile | undefined {
  return configuredRecord(store, resolve)?.profile;
}
