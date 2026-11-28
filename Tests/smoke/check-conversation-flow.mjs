/* global window, document, structuredClone */
import assert from 'node:assert/strict';

export async function checkConversationFlow(page, panel, screenshot) {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => {
    const snapshot = structuredClone(window.fixture.aiPanelSnapshot), task = snapshot.conversations[0], at = Date.now();
    task.status = 'running'; task.plan = [];
    snapshot.messages = [{ taskId: task.id, role: 'user', entryId: 'request', text: '帮我查一下为什么示例服务没起来。', createdAt: at - 100 }];
    snapshot.operations = [{ id: 'logs', taskId: task.id, hostId: 'prod', kind: 'command', status: 'succeeded', preview: '读取服务日志', createdAt: at - 90, completedAt: at - 70 }];
    snapshot.approvals = []; snapshot.inputs = []; snapshot.clarifications = []; snapshot.reasoningProgress = {}; snapshot.agentActivity = {};
    snapshot.execution = { [task.id]: { model: 'running', remote: 'idle', stopping: false, canStop: true } };
    snapshot.textProgress = { [task.id]: { id: 'live-reply', createdAt: at - 10, model: { provider: task.provider, modelId: task.modelId },
      text: '端口 8080 已被占用，服务没有启动。\n\n```yaml\nport: 8080' } };
    window.fixture.chatFlow = snapshot;
    window.fixture.inject({ type: 'snapshot', value: structuredClone(snapshot) });
  });
  const reply = panel.getByRole('article', { name: '助手消息', exact: true });
  const process = panel.locator('details[class*="turnProcess"]');
  await reply.getByText('端口 8080 已被占用，服务没有启动。', { exact: true }).waitFor();
  assert.equal(await reply.getByText('生成中', { exact: true }).isVisible(), true);
  assert.equal(await reply.locator('.hljs-attr').count(), 0, 'An open code fence does not re-highlight on every chunk');
  assert.equal(await process.getAttribute('open'), null);
  assert.equal(await panel.getByRole('region', { name: '独立执行状态', exact: true }).count(), 0, 'Runtime telemetry is not visible by default');
  assert.equal(await panel.getByRole('button', { name: '发送补充', exact: true }).isVisible(), true);
  assert.equal(await panel.getByRole('button', { name: '停止执行', exact: true }).isVisible(), true);
  await reply.evaluate((element) => { window.fixture.replyNode = element; window.fixture.replyParagraph = element.querySelector('p'); });
  await screenshot('chat-streaming-dark.png');

  await page.evaluate(() => {
    const snapshot = window.fixture.chatFlow, task = snapshot.conversations[0], progress = snapshot.textProgress[task.id];
    progress.text += '\n```\n\n### 检查结果\n\n| 项目 | 状态 |\n| --- | --- |\n| 服务 | 未启动 |\n| 配置 | 未修改 |\n\n> 如需修改配置，请先确认目标端口。';
    snapshot.messages.push({ taskId: task.id, entryId: 'durable-reply', streamId: progress.id, role: 'agent', createdAt: progress.createdAt, text: progress.text });
    task.status = 'answered'; snapshot.execution[task.id] = { model: 'idle', remote: 'idle', stopping: false, canStop: false };
    // Deliberately include both projections to cover the final/clear delivery boundary.
    window.fixture.inject({ type: 'snapshot', value: structuredClone(snapshot) });
  });
  await reply.getByRole('table').waitFor();
  await reply.locator('.hljs-attr').first().waitFor();
  assert.equal(await reply.count(), 1);
  assert.equal(await reply.evaluate((element) => element === window.fixture.replyNode && element.querySelector('p') === window.fixture.replyParagraph), true);
  assert.equal(await reply.getByText('生成中', { exact: true }).count(), 0);
  const resizer = page.getByRole('separator', { name: '调整 AI 助手宽度' });
  for (let step = 0; step < 16; step++) await resizer.press('ArrowRight');
  await resizer.evaluate((element) => element.blur());
  await screenshot('chat-completed-sidebar.png');
  for (let step = 0; step < 16; step++) await resizer.press('ArrowLeft');

  const layout = page.getByLabel('界面布局模式');
  await layout.getByText('Agent', { exact: true }).click();
  const main = page.locator('main').filter({ has: page.getByRole('article', { name: '助手消息', exact: true }) });
  await main.getByText('检查结果', { exact: true }).waitFor();
  await screenshot('chat-completed-agent-dark.png');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await screenshot('chat-completed-agent-light.png');
  await layout.getByText('SSH', { exact: true }).click();

  await page.evaluate(() => {
    const snapshot = window.fixture.chatFlow, task = snapshot.conversations[0];
    task.status = 'waiting-review'; snapshot.textProgress = {};
    const id = 'config-change';
    snapshot.operations.push({ id, taskId: task.id, hostId: 'prod', kind: 'command', status: 'proposed', preview: '将示例服务改用端口 8081', createdAt: Date.now() });
    snapshot.approvals.push({ id: 'approve-config', taskId: task.id, operationId: id, hostId: 'prod', fingerprint: 'fixture', title: '批准修改服务配置',
      explanation: '修改端口不会自动重启服务。', account: 'ubuntu', cwd: '/srv/example', impact: 'high', targets: ['/srv/example/config.yaml'],
      preview: '将示例服务改用端口 8081', expiresAt: Date.now() + 60_000 });
    window.fixture.inject({ type: 'snapshot', value: structuredClone(snapshot) });
  });
  const dock = panel.getByRole('region', { name: '对话待处理事项', exact: true });
  await dock.getByRole('button', { name: '批准这次操作', exact: true }).waitFor();
  assert.equal(await panel.getByRole('region', { name: '命令审批', exact: true }).count(), 1);
  assert.equal(await dock.getByText('执行账号：ubuntu · 工作目录：/srv/example · 影响：高').isVisible(), true);
  assert.equal(await panel.getByText('将示例服务改用端口 8081', { exact: true }).count(), 1);
  await screenshot('chat-awaiting-approval.png');
}
