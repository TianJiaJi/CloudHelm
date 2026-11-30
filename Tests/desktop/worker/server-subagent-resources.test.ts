import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SubagentResourceSnapshot } from '@cloudhelm/contracts';
import type { RuntimeMessage } from '@cloudhelm/contracts/runtime';
import { WorkerServer } from '../../../apps/desktop/src/worker/server.js';

const readSource = (relative: string): string =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../..', relative), 'utf8');

it('accepts a valid subagent resource snapshot and rejects an invalid one at the worker boundary', async () => {
  const events: RuntimeMessage[] = [], server = new WorkerServer((message) => events.push(message));
  const snapshot: SubagentResourceSnapshot = {
    mcpServers: [{ id: '01234567-89ab-cdef-0123-456789abcdef', label: 'Docs', kind: 'http', url: 'https://docs.example.com/mcp' }],
    skills: [{ id: 'deploy-checks', description: '部署前检查清单', body: '逐项核对回滚与备份。' }]
  };
  await server.dispatch({ method: 'update-subagent-resources', snapshot });
  // The worker re-validates: a malformed push never reaches session assembly.
  const malformed = { mcpServers: [], skills: [], extra: true } as unknown as SubagentResourceSnapshot;
  await expect(server.dispatch({ method: 'update-subagent-resources', snapshot: malformed }))
    .rejects.toThrow('子代理资源快照无效');
  const badServer = { mcpServers: [{ id: 'nope', label: 'x', kind: 'http', url: 'https://x.example.com/' }], skills: [] } as unknown as SubagentResourceSnapshot;
  await expect(server.dispatch({ method: 'update-subagent-resources', snapshot: badServer }))
    .rejects.toThrow('子代理资源快照无效');
  expect(events).toEqual([]); // resource pushes stay silent on the event stream
});

it('carries the W4 main-agent direct MCP switch on the same push, failing closed for absent input', async () => {
  const events: RuntimeMessage[] = [], server = new WorkerServer((message) => events.push(message));
  const snapshot: SubagentResourceSnapshot = { mcpServers: [], skills: [] };
  await server.dispatch({ method: 'update-subagent-resources', snapshot, mainAgentMcp: true });
  await server.dispatch({ method: 'update-subagent-resources', snapshot, mainAgentMcp: 'yes' as unknown as boolean });
  await server.dispatch({ method: 'update-subagent-resources', snapshot }); // 缺省即回落关闭
  expect(events).toEqual([]);
  // 源钉：开关沿 update-subagent-resources 单通道进入 worker，并挂在会话创建时的资源提供器上。
  const workerSource = readSource('apps/desktop/src/worker/server.ts');
  expect(workerSource).toContain('this.mainAgentMcp = call.mainAgentMcp === true;');
  expect(workerSource).not.toContain('this.mainAgentMcp = call.mainAgentMcp;'); // 非布尔输入必须收敛，不透传
  expect(workerSource).toContain('mainAgentMcp: this.mainAgentMcp');
  const mainSource = readSource('apps/desktop/src/main/index.ts');
  expect(mainSource).toContain('mainAgentMcp: agentMcpEnabled(store)');
});
