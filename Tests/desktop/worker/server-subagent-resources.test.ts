import { expect, it } from 'vitest';
import type { SubagentResourceSnapshot } from '@cloudhelm/contracts';
import type { RuntimeMessage } from '@cloudhelm/contracts/runtime';
import { WorkerServer } from '../../../apps/desktop/src/worker/server.js';

it('accepts a valid subagent resource snapshot and rejects an invalid one at the worker boundary', async () => {
  const events: RuntimeMessage[] = [], server = new WorkerServer((message) => events.push(message));
  const snapshot: SubagentResourceSnapshot = {
    mcpServers: [{ id: '01234567-89ab-cdef-0123-456789abcdef', label: 'Docs', endpoint: 'https://docs.example.com/mcp' }],
    skills: [{ id: 'deploy-checks', description: '部署前检查清单', body: '逐项核对回滚与备份。' }]
  };
  await server.dispatch({ method: 'update-subagent-resources', snapshot });
  // The worker re-validates: a malformed push never reaches session assembly.
  const malformed = { mcpServers: [], skills: [], extra: true } as unknown as SubagentResourceSnapshot;
  await expect(server.dispatch({ method: 'update-subagent-resources', snapshot: malformed }))
    .rejects.toThrow('子代理资源快照无效');
  const badServer = { mcpServers: [{ id: 'nope', label: 'x', endpoint: 'https://x.example.com/' }], skills: [] } as unknown as SubagentResourceSnapshot;
  await expect(server.dispatch({ method: 'update-subagent-resources', snapshot: badServer }))
    .rejects.toThrow('子代理资源快照无效');
  expect(events).toEqual([]); // resource pushes stay silent on the event stream
});
