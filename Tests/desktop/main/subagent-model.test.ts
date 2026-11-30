import { describe, expect, it } from 'vitest';
import type { ModelChoice } from '@cloudhelm/contracts';
import type { RuntimeProfile } from '@cloudhelm/contracts/runtime';
import type { SqliteStore } from '@cloudhelm/adapters';
import { readSubagentModelSelection, resolveSubagentProfile, saveSubagentModelSelection,
  subagentConfiguredProfile, type SubagentProfileResolver } from '../../../apps/desktop/src/main/subagent-model.js';

class MemoryStore {
  private readonly buckets = new Map<string, Map<string, unknown>>();
  get<T>(bucket: string, id: string): T | undefined {
    return structuredClone(this.buckets.get(bucket)?.get(id)) as T | undefined;
  }
  put(bucket: string, id: string, value: unknown): void {
    const values = this.buckets.get(bucket) ?? new Map<string, unknown>();
    values.set(id, structuredClone(value)); this.buckets.set(bucket, values);
  }
  remove(bucket: string, id: string): void { this.buckets.get(bucket)?.delete(id); }
}

const current: RuntimeProfile = { provider: 'cloudhelm-custom', modelId: 'conversation-model', apiKey: 'fixture-only' };

/** Fake plainRuntimeProfile: validates catalog membership and returns the
 * current credentialRevision so tests can rotate it to simulate drift. */
function fakeResolver(catalog: ModelChoice[], revisions: Record<string, string>): SubagentProfileResolver {
  return (selection) => {
    const entry = catalog.find((model) => model.provider === selection.provider && model.modelId === selection.modelId);
    if (!entry) throw new Error('未知模型');
    const revision = revisions[selection.provider];
    if (!revision) throw new Error('该供应商尚未配置 API Key');
    return { ...current, provider: selection.provider, modelId: selection.modelId,
      ...(selection.baseUrl ? { baseUrl: selection.baseUrl } : {}), credentialRevision: revision };
  };
}

describe('subagent model selection', () => {
  it('inherits the conversation profile when nothing is saved', () => {
    const store = new MemoryStore();
    const resolve = fakeResolver([], {});
    expect(resolveSubagentProfile(store as unknown as SqliteStore, resolve, current)).toBe(current);
    expect(subagentConfiguredProfile(store as unknown as SqliteStore, resolve)).toBeUndefined();
    expect(readSubagentModelSelection(store as unknown as SqliteStore)).toBeUndefined();
  });

  it('round-trips a saved selection with its credential snapshot', () => {
    const store = new MemoryStore();
    const resolve = fakeResolver([{ provider: 'openai', modelId: 'gpt-4o' }], { openai: 'rev-1' });
    saveSubagentModelSelection(store as unknown as SqliteStore, resolve,
      { provider: 'openai', modelId: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' });
    expect(readSubagentModelSelection(store as unknown as SqliteStore))
      .toEqual({ provider: 'openai', modelId: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' });
    const resolved = resolveSubagentProfile(store as unknown as SqliteStore, resolve, current);
    expect(resolved.provider).toBe('openai'); expect(resolved.modelId).toBe('gpt-4o');
    expect(resolved.credentialRevision).toBe('rev-1');
    expect(subagentConfiguredProfile(store as unknown as SqliteStore, resolve)?.modelId).toBe('gpt-4o');
  });

  it('clears the selection so subagents inherit again', () => {
    const store = new MemoryStore();
    const resolve = fakeResolver([{ provider: 'openai', modelId: 'gpt-4o' }], { openai: 'rev-1' });
    saveSubagentModelSelection(store as unknown as SqliteStore, resolve, { provider: 'openai', modelId: 'gpt-4o' });
    saveSubagentModelSelection(store as unknown as SqliteStore, resolve, null);
    expect(readSubagentModelSelection(store as unknown as SqliteStore)).toBeUndefined();
    expect(resolveSubagentProfile(store as unknown as SqliteStore, resolve, current)).toBe(current);
  });

  it('rejects invalid selections before storing anything', () => {
    const store = new MemoryStore();
    const resolve = fakeResolver([], {});
    const cast = store as unknown as SqliteStore;
    expect(() => saveSubagentModelSelection(cast, resolve, { provider: 'openai' } as never)).toThrow('子代理模型选择无效');
    expect(() => saveSubagentModelSelection(cast, resolve, { provider: 'openai', modelId: 'nope' })).toThrow('未知模型');
    expect(readSubagentModelSelection(cast)).toBeUndefined();
  });

  it('refuses to store a profile lacking an independent credential binding', () => {
    const store = new MemoryStore();
    const resolve: SubagentProfileResolver = () => ({ ...current, provider: 'openai', modelId: 'gpt-4o' });
    expect(() => saveSubagentModelSelection(store as unknown as SqliteStore, resolve,
      { provider: 'openai', modelId: 'gpt-4o' })).toThrow('子代理模型缺少独立的凭据绑定');
    expect(readSubagentModelSelection(store as unknown as SqliteStore)).toBeUndefined();
  });

  it('surfaces credential drift instead of silently repointing the subagent', () => {
    const store = new MemoryStore();
    const revisions = { openai: 'rev-1' };
    const resolve = fakeResolver([{ provider: 'openai', modelId: 'gpt-4o' }], revisions);
    saveSubagentModelSelection(store as unknown as SqliteStore, resolve, { provider: 'openai', modelId: 'gpt-4o' });
    revisions.openai = 'rev-2';
    expect(() => resolveSubagentProfile(store as unknown as SqliteStore, resolve, current))
      .toThrow('子代理模型绑定的凭据或地址已变更，请在设置的子代理模型段重新保存，或清除选择以继承对话模型。');
    expect(() => subagentConfiguredProfile(store as unknown as SqliteStore, resolve)).toThrow('已变更');
    // Re-saving with the new revision restores resolution.
    saveSubagentModelSelection(store as unknown as SqliteStore, resolve, { provider: 'openai', modelId: 'gpt-4o' });
    expect(resolveSubagentProfile(store as unknown as SqliteStore, resolve, current).credentialRevision).toBe('rev-2');
  });

  it('ignores a malformed stored record and falls back to inheritance', () => {
    const store = new MemoryStore();
    store.put('settings', 'subagent-model', { provider: 123, modelId: true });
    const resolve = fakeResolver([], {});
    expect(readSubagentModelSelection(store as unknown as SqliteStore)).toBeUndefined();
    expect(resolveSubagentProfile(store as unknown as SqliteStore, resolve, current)).toBe(current);
  });
});
