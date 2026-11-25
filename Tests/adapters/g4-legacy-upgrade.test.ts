// G4-01：历史兼容。三源真实 fixtures（见 fixtures/g4-legacy/README.md）在 HEAD 下
// 的升级、无损打开与重复启动；Pi 旧会话（0.99.1/1.5.0）在当前 SDK 下的恢复。
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { Type } from 'typebox';
import { LATEST_SCHEMA_VERSION, SqliteStore } from '../../packages/adapters/src/sqlite-store.js';
import { createConversationSession } from '../../packages/adapters/src/pi-session.js';
import { openAiFixture } from './pi-session-fixture.js';

const fixtureRoot = join(fileURLToPath(new URL('./fixtures/g4-legacy/', import.meta.url)));
const allVersions = Array.from({ length: LATEST_SCHEMA_VERSION }, (_, index) => index + 1);

async function tempCopy(name: string, prefix: string): Promise<{ file: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const file = join(root, `${name}.sqlite`);
  await copyFile(join(fixtureRoot, `${name}.sqlite`), file);
  return { file, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function snapshot(db: Database.Database): { versions: number[]; records: Array<{ bucket: string; id: string; value: string }>; tables: string[] } {
  return {
    versions: db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => (row as { version: number }).version),
    records: db.prepare('SELECT bucket, id, value FROM records ORDER BY bucket, id').all() as Array<{ bucket: string; id: string; value: string }>,
    tables: db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => (row as { name: string }).name)
  };
}

it('G4-01a：34d8ce8（schema v11）升级到 v16，迁移完整、记录无损、可重复启动', async () => {
  const { file, cleanup } = await tempCopy('legacy-v11-34d8ce8', 'cloudhelm-g4-upgrade-v11-');
  try {
    const store = new SqliteStore(file);
    try {
      const raw = new Database(file, { readonly: true });
      try {
        const after = snapshot(raw);
        expect(after.versions).toEqual(allVersions);
        expect(after.tables).toEqual(expect.arrayContaining(['records', 'terminal_logs', 'content_references',
          'request_budget_receipts', 'data_repairs', 'host_capabilities', 'operation_delegations']));
        expect(after.records).toHaveLength(7);
        expect(JSON.parse(after.records.find((row) => row.bucket === 'tasks' && row.id === 'task-legacy')!.value))
          .toMatchObject({ id: 'task-legacy', status: 'paused', provider: 'deepseek', requestCount: 2 });
        expect(JSON.parse(after.records.find((row) => row.bucket === 'hosts' && row.id === 'host-legacy')!.value))
          .toMatchObject({ id: 'host-legacy', protectedReadPaths: ['/etc'], protectedWritePaths: ['/etc'] });
        expect(JSON.parse(after.records.find((row) => row.bucket === 'operations' && row.id === 'op-legacy')!.value))
          .toMatchObject({ id: 'op-legacy', status: 'succeeded' });
        expect(raw.prepare('SELECT count(*) AS count FROM terminal_logs').get()).toEqual({ count: 1 });
        expect(raw.prepare('SELECT count(*) AS count FROM content_references').get()).toEqual({ count: 1 });
      } finally { raw.close(); }
    } finally { store.close(); }
    const reopened = new SqliteStore(file);
    try {
      const probe = new Database(file, { readonly: true });
      try {
        const after = snapshot(probe);
        expect(after.versions).toEqual(allVersions);
        expect(after.records).toHaveLength(7);
      } finally { probe.close(); }
    } finally { reopened.close(); }
  } finally { await cleanup(); }
});

it('G4-01b：5b66d92（schema v16）在 HEAD 下无损打开，记录不被改写', async () => {
  const { file, cleanup } = await tempCopy('legacy-v16-5b66d92', 'cloudhelm-g4-open-v16-');
  try {
    const beforeConnection = new Database(file, { readonly: true });
    const before = snapshot(beforeConnection);
    beforeConnection.close();
    expect(before.versions).toEqual(allVersions);
    const store = new SqliteStore(file);
    try { expect(store.get('tasks', 'task-legacy')).toMatchObject({ id: 'task-legacy', status: 'paused' }); }
    finally { store.close(); }
    const afterConnection = new Database(file, { readonly: true });
    const after = snapshot(afterConnection);
    afterConnection.close();
    expect(after.versions).toEqual(allVersions);
    expect(after.records).toEqual(before.records);
    expect(after.tables).toEqual(before.tables);
  } finally { await cleanup(); }
});

it('G4-01c：基线库（272b37a）与升级后的旧库结构等价、可打开', async () => {
  const { file, cleanup } = await tempCopy('baseline-head-272b37a', 'cloudhelm-g4-baseline-');
  try {
    const store = new SqliteStore(file);
    try {
      expect(store.get('settings', 'model-profile')).toMatchObject({ provider: 'deepseek', modelId: 'deepseek-flash' });
      const raw = new Database(file, { readonly: true });
      try { expect(snapshot(raw).versions).toEqual(allVersions); }
      finally { raw.close(); }
    } finally { store.close(); }
  } finally { await cleanup(); }
});

it('G4-01d：Pi 1.5.0 会话（5b66d92 真实生成）在当前 SDK 下恢复，无请求无重放', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cloudhelm-g4-pi15-'));
  const id = 'g4-legacy-session';
  const destination = join(root, `${id}.jsonl`);
  const fixture = await openAiFixture(async () => ({ text: 'Continue without replay.' }));
  let session: Awaited<ReturnType<typeof createConversationSession>> | undefined;
  const beforeRequest = vi.fn();
  const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'unexpected' }], details: undefined }));
  try {
    await copyFile(join(fixtureRoot, 'pi-15-5b66d92-session.jsonl'), destination);
    const original = await readFile(destination, 'utf8');
    session = await createConversationSession({
      profile: { provider: 'cloudhelm-custom', modelId: 'fixture', baseUrl: fixture.baseUrl, apiKey: 'g4-synthetic-key' },
      storage: { directory: root, id, restore: true }, systemPrompt: 'G4 recovery check.',
      tools: [{ name: 'observe', label: 'Observe', description: 'Never invoked during restore',
        parameters: Type.Object({}), replay: 'never', execute }],
      clarification: { ask: async () => [] }, assertActive() {}, beforeRequest, event: () => {}
    });
    expect(fixture.requests).toHaveLength(0);
    expect(beforeRequest).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    const saved = await readFile(destination, 'utf8');
    expect(saved.startsWith(original)).toBe(true);
  } finally { session?.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
