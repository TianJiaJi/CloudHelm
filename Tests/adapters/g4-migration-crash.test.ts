// G4-01：迁移中断。v11 旧库在升级过程中被注入磁盘故障：
// 故障迁移整体回滚、已提交迁移保持、旧数据无损、重试后升级完成。
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { LATEST_SCHEMA_VERSION, SqliteStore } from '../../packages/adapters/src/sqlite-store.js';

const fixtureFile = join(fileURLToPath(new URL('./fixtures/g4-legacy/', import.meta.url)), 'legacy-v11-34d8ce8.sqlite');

async function withLegacyCopy(name: string, run: (file: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), `cloudhelm-g4-crash-${name}-`));
  const file = join(root, 'legacy.sqlite');
  await copyFile(fixtureFile, file);
  try { await run(file); } finally { await rm(root, { recursive: true, force: true }); }
}

function versions(db: Database.Database): number[] {
  return db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => (row as { version: number }).version);
}

function expectLegacyDataIntact(db: Database.Database): void {
  expect(db.prepare('SELECT count(*) AS count FROM records').get()).toEqual({ count: 7 });
  const task = JSON.parse((db.prepare("SELECT value FROM records WHERE bucket = 'tasks' AND id = 'task-legacy'").get() as { value: string }).value);
  expect(task).toMatchObject({ id: 'task-legacy', status: 'paused', provider: 'deepseek' });
}

it('G4-01e：v11→v16 升级在 v15 处中断，v15 整体回滚、旧数据无损，重试后全部完成', async () => {
  await withLegacyCopy('v15', async (file) => {
    const sabotage = new Database(file);
    sabotage.exec(`CREATE TRIGGER fail_v15 BEFORE INSERT ON schema_migrations WHEN NEW.version = 15
      BEGIN SELECT RAISE(ABORT, 'simulated v15 disk failure'); END;`);
    sabotage.close();
    expect(() => new SqliteStore(file)).toThrow('simulated v15 disk failure');
    const inspection = new Database(file);
    try {
      expectLegacyDataIntact(inspection);
      expect(inspection.prepare("SELECT name FROM sqlite_master WHERE name = 'host_capabilities'").all()).toEqual([]);
      expect(versions(inspection).filter((version) => version >= 15)).toEqual([]);
      inspection.exec('DROP TRIGGER fail_v15');
    } finally { inspection.close(); }
    const store = new SqliteStore(file);
    try {
      const done = new Database(file, { readonly: true });
      try {
        expect(versions(done)).toEqual(Array.from({ length: LATEST_SCHEMA_VERSION }, (_, index) => index + 1));
        expectLegacyDataIntact(done);
      } finally { done.close(); }
    } finally { store.close(); }
  });
});

it('G4-01f：v11→v16 升级在 v16 处中断，v16 回滚（v15 已独立提交），重试后全部完成', async () => {
  await withLegacyCopy('v16', async (file) => {
    const sabotage = new Database(file);
    sabotage.exec(`CREATE TRIGGER fail_v16 BEFORE INSERT ON schema_migrations WHEN NEW.version = 16
      BEGIN SELECT RAISE(ABORT, 'simulated v16 disk failure'); END;`);
    sabotage.close();
    expect(() => new SqliteStore(file)).toThrow('simulated v16 disk failure');
    const inspection = new Database(file);
    try {
      expectLegacyDataIntact(inspection);
      // 每个迁移独立事务：v15 已提交（幂等推进），v16 整体回滚。
      expect(inspection.prepare("SELECT name FROM sqlite_master WHERE name = 'operation_delegations'").all()).toEqual([]);
      expect(versions(inspection)).toContain(15);
      expect(versions(inspection)).not.toContain(16);
      inspection.exec('DROP TRIGGER fail_v16');
    } finally { inspection.close(); }
    const store = new SqliteStore(file);
    try {
      const done = new Database(file, { readonly: true });
      try {
        expect(versions(done)).toEqual(Array.from({ length: LATEST_SCHEMA_VERSION }, (_, index) => index + 1));
        expectLegacyDataIntact(done);
      } finally { done.close(); }
    } finally { store.close(); }
  });
});
