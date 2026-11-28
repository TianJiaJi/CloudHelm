// G4-A 反证：会话绑定的唯一远端写路径。源码结构变化使本文件失败时，
// 必须同步更新 docs/G4_ENTRYPOINT_MATRIX.md 而不是放宽断言。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SshTransport, SshCommandTerminal } from '@cloudhelm/adapters';
import type { RuntimeCall, RuntimeHost } from '@cloudhelm/contracts/runtime';
import { securityWorker } from './security-worker-fixture.js';

vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => false } }));
afterEach(() => vi.restoreAllMocks());

const repoRoot = join(fileURLToPath(import.meta.url), '..', '..', '..', '..');
const host: RuntimeHost = { id: 'host', label: 'fixture', address: '192.0.2.1', port: 22, username: 'user', auth: 'agent',
  status: 'connected', protectedPaths: [], defaultMode: 'permissive', policyRevision: 1 };
async function readSource(relative: string): Promise<string> {
  return readFile(join(repoRoot, relative), 'utf8');
}

describe('G4-A：单一写路径（静态结构）', () => {
  it('start-task 在 Main 侧恰有两个调用点：新任务与恢复', async () => {
    const source = await readSource('apps/desktop/src/main/conversation-ipc.ts');
    expect(source.match(/method: 'start-task'/g) ?? []).toHaveLength(2);
    expect(source).toContain('restored: true');
  });

  it('Worker dispatch 恰有一个 start-task 分支，含会话绑定校验与幂等守卫', async () => {
    const source = await readSource('apps/desktop/src/worker/server.ts');
    expect(source.match(/case 'start-task'/g) ?? []).toHaveLength(1);
    expect(source).toContain('Native session binding required');
    expect(source).toContain('tasks.has(call.task.id)');
    expect(source).toContain('Task is already active');
  });

  it('TaskRunner 只在 server.ts 的 start-task 分支实例化', async () => {
    const serverSource = await readSource('apps/desktop/src/worker/server.ts');
    expect((serverSource.match(/new TaskRunner\(/g) ?? []).length).toBeGreaterThan(0);
    const others = ['task-runner.ts', 'execution-scheduler.ts'].map((name) => join('apps/desktop/src/worker', name));
    for (const relative of others) {
      const source = await readSource(relative);
      expect(source.match(/new TaskRunner\(/g) ?? []).toHaveLength(0);
    }
  });

  it('远端写执行经 SafetyGate 放行后由 executor 执行，executor 为 HostSerialExecutor', async () => {
    const scheduler = await readSource('apps/desktop/src/worker/execution-scheduler.ts');
    expect(scheduler).toContain('new SafetyGate({');
    expect(scheduler).toContain('createGate(');
    const executor = await readSource('packages/application/src/host-serial-executor.ts');
    expect(executor).toContain('class HostSerialExecutor implements OperationExecutor');
  });

  it('SSH 组件只在 server.ts 组装：唯一 transport、终端池统一开口，编排层仅接收注入', async () => {
    const server = await readSource('apps/desktop/src/worker/server.ts');
    expect(server.match(/new SshTransport\(/g) ?? []).toHaveLength(1);
    expect(server.match(/new SshCommandTerminal\(/g) ?? []).toHaveLength(1);
    for (const relative of ['apps/desktop/src/worker/task-runner.ts', 'apps/desktop/src/worker/execution-scheduler.ts',
      'apps/desktop/src/worker/intent-manager.ts']) {
      const source = await readSource(relative);
      expect(source).not.toMatch(/new SshTransport\(/);
      expect(source).not.toMatch(/new SshCommandTerminal\(/);
    }
  });
});

describe('G4-A：单一写路径（运行时守卫）', () => {
  it('同一 server 上重复 start-task 被幂等守卫拒绝', async () => {
    const f = await securityWorker(host);
    try {
      const task = f.task('g4-single-write-path-duplicate');
      const profile = { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:9' };
      await f.start(task, profile);
      await expect(f.start(task, profile)).rejects.toThrow('Task is already active');
    } finally { await f.close(); }
  });

  it('缺少 sessionDirectory 的 start-task 被会话绑定校验拒绝', async () => {
    const f = await securityWorker(host);
    try {
      const task = f.task('g4-single-write-path-no-session-dir');
      const profile = { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:9' };
      // 载荷缺 sessionDirectory：模拟绕过类型检查的 IPC 输入（被攻陷的 renderer）。
      await expect(f.server.dispatch({ method: 'start-task', task, hosts: [host], profile } as unknown as RuntimeCall))
        .rejects.toThrow('Native session binding required');
    } finally { await f.close(); }
  });

  it('start-task 不触碰 SSH：连接与终端在派发守卫层保持零调用', async () => {
    const connect = vi.spyOn(SshTransport.prototype, 'connect').mockResolvedValue(undefined as never);
    const terminalExecute = vi.spyOn(SshCommandTerminal.prototype, 'execute');
    const f = await securityWorker(host);
    try {
      const task = f.task('g4-single-write-path-no-ssh');
      await f.start(task, { provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:9' });
      expect(connect).not.toHaveBeenCalled();
      expect(terminalExecute).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });
});
