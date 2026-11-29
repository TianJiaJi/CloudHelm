import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { SubagentActionEvent, SubagentAgentRecord } from '@cloudhelm/contracts';
import { SubagentAgentCard } from '../../../apps/desktop/src/renderer/subagent-agent-card.js';

const record: SubagentAgentRecord = { agentId: `sa-${'a'.repeat(36)}`, taskId: 'task-1', briefing: '调研容器化方案',
  targetHostId: 'host-1', kind: 'research', status: 'running', createdAt: Date.now() - 5_000 };
const html = (value: SubagentAgentRecord, actions: SubagentActionEvent[] = []) =>
  renderToStaticMarkup(createElement(SubagentAgentCard, { record: value, actions, report: () => {} }))
    .replace(/<!--.*?-->/gu, '');

it('renders a live agent with the mirrored action trail and a termination control', () => {
  const output = html(record, [{ agentId: record.agentId, taskId: 'task-1', kind: 'command', text: 'docker ps', durationMs: 1_200, createdAt: 1 }]);
  expect(output).toContain('data-subagent-state="live"');
  expect(output).toContain('调研子代理');
  expect(output).toContain('运行中');
  expect(output).toContain('docker ps');
  expect(output).toContain('终止');
});

it('auto-expands the pending question with options and a custom answer field', () => {
  const output = html({ ...record, status: 'needs_input',
    pendingQuestion: { question: '是否覆盖现有配置？', options: ['覆盖', '跳过'], askedAt: 1 } });
  expect(output).toContain('等待回答');
  expect(output).toMatch(/<details[^>]*open/u);
  expect(output).toContain('是否覆盖现有配置？');
  expect(output).toContain('跳过');
  expect(output).toContain('aria-label="自定义回答"');
});

it('lists prepare artifacts with their push outcomes', () => {
  const output = html({ ...record, kind: 'prepare', status: 'done', finishedAt: 70_000,
    receipt: { kind: 'prepare', verification: { checks: ['sha256 已核对'], results: '全部通过' },
      modifications: ['新增 compose.yaml'],
      artifacts: [
        { path: '/tmp/app.tar.gz', bytes: 2_048, sha256: 'a'.repeat(64),
          push: { status: 'uploaded', remotePath: '/srv/app.tar.gz', bytes: 2_048, sha256: 'a'.repeat(64) } },
        { path: '/tmp/skip.tar.gz', bytes: 10, sha256: 'b'.repeat(64) }
      ] } });
  expect(output).toContain('data-subagent-state="ended"');
  expect(output).toContain('交付清单');
  expect(output).toContain('/tmp/app.tar.gz');
  expect(output).toContain('已推送：/srv/app.tar.gz');
  expect(output).toContain('未推送');
  expect(output).toContain('2.0 KiB');
});

it('keeps the research conclusion collapsible next to evidence and validity', () => {
  const output = html({ ...record, status: 'done', finishedAt: 70_000,
    receipt: { kind: 'research', conclusion: '推荐容器化部署', evidence: ['官方镜像已验证'], alternatives: ['裸机部署'], validity: '依据充分' } });
  expect(output).toMatch(/<details[^>]*><summary>结论<\/summary>/u);
  expect(output).toContain('推荐容器化部署');
  expect(output).toContain('官方镜像已验证');
  expect(output).toContain('效度');
});

it('dims ended agents, keeps the archive note and drops the termination control', () => {
  const output = html({ ...record, status: 'killed', finishedAt: 70_000 });
  expect(output).toContain('data-subagent-state="ended"');
  expect(output).toContain('已终止');
  expect(output).toContain('会话记录已保留，可在会话存档中回放');
  expect(output).not.toContain('终止</button>');
});
