// G4-A：用真实旧版本代码生成升级源 fixtures（SQLite 旧库 + Pi 旧会话）。
// 用法：node scripts/g4-generate-legacy-fixtures.mjs
// 依赖 .cache/g4-source/{34d8ce8,5b66d92} 两个 worktree（pnpm install --frozen-lockfile 已就绪）。
// 产物写入 Tests/adapters/fixtures/g4-legacy/，并重建 MANIFEST.json 与 README.md。
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { spawnSync } from 'node:child_process';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = join(repoRoot, 'Tests', 'adapters', 'fixtures', 'g4-legacy');
const sources = [
  { name: '34d8ce8', path: join(repoRoot, '.cache', 'g4-source', '34d8ce8'), schema: 11, pi: '0.99.1' },
  { name: '5b66d92', path: join(repoRoot, '.cache', 'g4-source', '5b66d92'), schema: 16, pi: '1.5.0' },
  { name: '272b37a', path: repoRoot, schema: 16, pi: '1.6.0', headBaseline: true }
];

// 临时测试写入被测源码树的 Tests/ 下，相对导入指向该版本自身的生产代码。
const sqliteTemplate = `import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { it } from 'vitest';
import { SqliteStore } from '../../packages/adapters/src/sqlite-store.js';

it('g4 legacy fixture database', async () => {
  const out = process.env.G4_FIXTURE_OUT;
  if (!out) throw new Error('G4_FIXTURE_OUT is required');
  await mkdir(out, { recursive: true });
  const store = new SqliteStore(join(out, 'legacy.sqlite'));
  const now = 1764000000000;
  store.put('settings', 'model-profile', { provider: 'deepseek', modelId: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' });
  store.put('hosts', 'host-legacy', { id: 'host-legacy', name: 'legacy-host', address: '10.10.120.134:22',
    username: 'admin', authMode: 'password', defaultMode: 'ask', protectedPaths: [], protectedReadPaths: ['/etc'],
    protectedWritePaths: ['/etc'], policyRevision: 1, status: 'disconnected', createdAt: now, updatedAt: now });
  store.put('tasks', 'task-legacy', { id: 'task-legacy', goal: 'G4 legacy fixture task', hostIds: ['host-legacy'],
    localScopes: [], status: 'paused', modelId: 'deepseek-flash', provider: 'deepseek',
    reviewModesByHost: { 'host-legacy': 'ask' }, reviewRevision: 1, requestCount: 2, requestLimit: 40,
    createdAt: now, updatedAt: now, summary: 'legacy fixture' });
  store.put('operations', 'op-legacy', { id: 'op-legacy', taskId: 'task-legacy', toolCallId: 'call-legacy',
    command: 'ls -la /var/log', status: 'succeeded', createdAt: now, updatedAt: now });
  store.put('model-requests', 'task-legacy:req-legacy', { taskId: 'task-legacy', request: 'req-legacy', createdAt: now, status: 'completed' });
  store.put('messages', 'task-legacy:msg-legacy', { taskId: 'task-legacy', role: 'agent', text: 'legacy fixture message', createdAt: now });
  store.put('clarifications', 'clar-legacy', { id: 'clar-legacy', taskId: 'task-legacy', status: 'answered', createdAt: now, updatedAt: now });
  store.appendLog('terminal-legacy', 'legacy terminal log line\\n');
  store.putReference('ref-legacy', 'legacy reference content');
  store.close();
  // WAL 伴生文件在 Windows 上可能残留；checkpoint 并切回 DELETE 日志模式，确保主文件自包含。
  const db = new Database(join(out, 'legacy.sqlite'));
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.pragma('journal_mode = DELETE');
  db.close();
});
`;

// 仅在 5b66d92（Pi 1.5.0）下运行：用真实 SDK 与回环 fixture 生成一个会话 JSONL。
const sessionTemplate = `import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'vitest';
import { createConversationSession } from '../../packages/adapters/src/pi-session.js';
import { openAiFixture } from './pi-session-fixture.js';

it('g4 legacy fixture session', async () => {
  const out = process.env.G4_FIXTURE_OUT;
  if (!out) throw new Error('G4_FIXTURE_OUT is required');
  const fixture = await openAiFixture(async () => ({ text: 'G4 legacy fixture reply' }));
  const directory = join(out, 'sessions');
  await mkdir(directory, { recursive: true });
  const session = await createConversationSession({ profile: { provider: 'cloudhelm-custom', modelId: 'fixture',
    apiKey: 'g4-synthetic-key', baseUrl: fixture.baseUrl }, systemPrompt: 'G4 legacy fixture session.',
    tools: [], clarification: { ask: async () => [] }, assertActive() {}, beforeRequest() {}, event() {},
    storage: { directory, id: 'g4-legacy-session', restore: false } });
  await session.prompt('G4 legacy fixture prompt');
  await session.waitForIdle();
  session.dispose();
  await fixture.close();
  const transcripts = (await readdir(directory)).filter((name) => name.endsWith('.jsonl'));
  if (transcripts.length !== 1) throw new Error(\`expected one transcript, found \${transcripts.length}\`);
  await copyFile(join(directory, transcripts[0]!), join(out, 'session.jsonl'));
});
`;

function runIn(source, testFile, testName, template, env, outputName) {
  const testPath = join(source.path, 'Tests', 'adapters', testName);
  return new Promise((resolveRun, rejectRun) => {
    (async () => {
      await writeFile(testPath, template);
      const result = spawnSync('pnpm', ['exec', 'vitest', 'run', `Tests/adapters/${testName}`],
        { cwd: source.path, shell: true, env: { ...process.env, ...env }, encoding: 'utf8' });
      await rm(testPath, { force: true });
      if (result.status !== 0) {
        rejectRun(new Error(`vitest failed for ${source.name} (${outputName}):\n${(result.stdout ?? '') + (result.stderr ?? '')}`));
        return;
      }
      resolveRun();
    })().catch(rejectRun);
  });
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function main() {
  const work = await mkdtemp(join(tmpdir(), 'g4-fixtures-'));
  const manifest = { generatedAt: new Date().toISOString(), sources: [], files: [] };
  try {
    await mkdir(fixtureDir, { recursive: true });
    for (const source of sources) {
      const out = join(work, source.name);
      await mkdir(out, { recursive: true });
      await runIn(source, null, 'g4-fixture-gen.tmp.test.ts', sqliteTemplate, { G4_FIXTURE_OUT: out }, 'sqlite');
      const dbFile = join(out, 'legacy.sqlite');
      const label = source.headBaseline
        ? `baseline-head-${source.name}.sqlite`
        : `legacy-v${source.schema}-${source.name}.sqlite`;
      await copyFile(dbFile, join(fixtureDir, label));
      manifest.sources.push({ commit: source.name, schemaVersion: source.schema, pi: source.pi, role: source.headBaseline ? 'baseline' : 'upgrade-source' });
      manifest.files.push({ name: label, source: source.name, sha256: await sha256(join(fixtureDir, label)) });
      console.log(`generated ${label}`);
    }
    // Pi 1.5.0 会话：仅 5b66d92 提供（0.99.1 会话沿用真实 pi-0991 fixture）。
    const sessionOut = join(work, 'session');
    await mkdir(sessionOut, { recursive: true });
    await runIn(sources[1], null, 'g4-session-gen.tmp.test.ts', sessionTemplate, { G4_FIXTURE_OUT: sessionOut }, 'session');
    await copyFile(join(sessionOut, 'session.jsonl'), join(fixtureDir, 'pi-15-5b66d92-session.jsonl'));
    manifest.files.push({ name: 'pi-15-5b66d92-session.jsonl', source: '5b66d92', sha256: await sha256(join(fixtureDir, 'pi-15-5b66d92-session.jsonl')) });
    console.log('generated pi-15-5b66d92-session.jsonl');
    await copyFile(join(repoRoot, 'Tests', 'adapters', 'fixtures', 'pi-0991-history.jsonl'),
      join(fixtureDir, 'pi-0991-34d8ce8-session.jsonl'));
    manifest.files.push({ name: 'pi-0991-34d8ce8-session.jsonl', source: 'pi-0991-history.jsonl（真实 0.99.1 SDK 生成）',
      sha256: await sha256(join(fixtureDir, 'pi-0991-34d8ce8-session.jsonl')) });
    console.log('copied pi-0991-34d8ce8-session.jsonl');
    await writeFile(join(fixtureDir, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
    await writeFile(join(fixtureDir, 'README.md'), [
      '# G4 升级源 fixtures',
      '',
      '本目录文件由 `scripts/g4-generate-legacy-fixtures.mjs` 生成，禁止手工修改。',
      'SQLite 旧库与 Pi 1.5.0 会话均由对应旧版本 worktree 的真实生产代码生成：',
      '',
      '- `legacy-v11-34d8ce8.sqlite`：34d8ce8（schema v11，Pi 0.99.1）的 SqliteStore 建库并写入代表性记录。',
      '- `legacy-v16-5b66d92.sqlite`：5b66d92（schema v16，Pi 1.5.0）同上。',
      '- `baseline-head-272b37a.sqlite`：HEAD（272b37a + Pi 1.6.0）基线对照库。',
      '- `pi-0991-34d8ce8-session.jsonl`：真实 Pi 0.99.1 会话（复制自 `../pi-0991-history.jsonl`）。',
      '- `pi-15-5b66d92-session.jsonl`：5b66d92 下用真实 Pi 1.5.0 SDK 与回环 fixture 生成的会话。',
      '',
      '记录内容为合成数据，不含任何真实凭据；时间戳固定保证可重复校验。',
      '再生成方式：准备 `.cache/g4-source/{34d8ce8,5b66d92}` worktree 并 `pnpm install --frozen-lockfile` 后运行生成脚本。',
      ''
    ].join('\n'));
    console.log(`fixtures written to ${fixtureDir}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

await main();
