/* global window, document, structuredClone */
import assert from 'node:assert/strict';

export async function checkConversationTimeline(page, screenshot) {
  await page.evaluate(async () => {
    const snapshot = await window.cloudhelm.snapshot();
    window.fixture.beforeTimeline = snapshot;
    const next = structuredClone(snapshot);
    const taskId = next.conversations[0].id;
    next.conversations[0].status = 'running';
    next.conversations[0].plan = [];
    next.approvals = [];
    next.inputs = [];
    next.messages = [
      { taskId, role: 'user', entryId: 'disk-input', text: '检查这台服务器的磁盘占用', createdAt: 100 },
      { taskId, role: 'agent', entryId: 'disk-progress', text: '我会检查文件系统使用情况。', createdAt: 200 }
    ];
    next.operations = [{ id: 'disk-check', taskId, hostId: 'prod', kind: 'command', preview: 'df -h',
      status: 'succeeded', exitCode: 0, outputTail: '/dev/sda1 145G 54G 92G 37% /', createdAt: 300 }];
    window.fixture.timelineSnapshot = next;
    window.fixture.inject({ type: 'snapshot', value: next });
  });
  const processes = page.locator('details[class*="turnProcess"]');
  await page.getByText('df -h', { exact: true }).waitFor();
  // The first text precedes this command, so it is progress rather than its explanation.
  const runningText = await page.locator('[class*="agentScroll"]').innerText();
  assert.ok(runningText.indexOf('我会检查') < runningText.indexOf('df -h'));
  await page.evaluate(() => {
    const next = structuredClone(window.fixture.timelineSnapshot);
    next.conversations[0].status = 'paused';
    // A fast reply may share the operation's millisecond timestamp.
    next.messages.push({ taskId: next.conversations[0].id, role: 'agent', entryId: 'disk-answer',
      text: '根分区使用率 **37%**，剩余 **92G**，目前空间充足。', createdAt: 300 });
    window.fixture.timelineSnapshot = next;
    window.fixture.inject({ type: 'snapshot', value: next });
  });
  const summary = page.locator('article').filter({ hasText: '根分区使用率' });
  await summary.waitFor();
  assert.equal(await processes.first().getAttribute('open'), null);
  assert.equal(await processes.first().getByText('正在处理', { exact: true }).count(), 0);
  assert.equal(await page.getByText('df -h', { exact: true }).count(), 0, 'Raw operations do not compete with the answer until expanded');
  await processes.first().locator(':scope > summary').click();
  await processes.first().getByText('我会检查文件系统使用情况。', { exact: true }).waitFor();
  const order = () => page.evaluate(() => {
    const main = document.querySelector('[class*="agentScroll"]');
    return main.innerText;
  });
  let text = await order();
  assert.ok(text.indexOf('检查这台服务器') < text.indexOf('我会检查'));
  assert.ok(text.indexOf('我会检查') < text.indexOf('df -h'));
  assert.ok(text.indexOf('df -h') < text.indexOf('根分区使用率'), 'Final analysis must follow command output');
  await screenshot('disk-analysis-timeline.png');
  await page.evaluate(() => {
    const next = structuredClone(window.fixture.timelineSnapshot);
    const taskId = next.conversations[0].id;
    next.messages.push({ taskId, role: 'user', entryId: 'inode-input', text: '再看看 inode', createdAt: 400 },
      { taskId, role: 'agent', entryId: 'inode-answer', text: 'inode 使用率为 3%，目前充足。', createdAt: 600 });
    next.operations.push({ ...next.operations[0], id: 'inode-check', preview: 'df -i',
      outputTail: '/dev/sda1 100000 3000 97000 3% /', createdAt: 500 });
    window.fixture.timelineSnapshot = next;
    window.fixture.inject({ type: 'snapshot', value: next });
  });
  await page.getByText('inode 使用率为 3%，目前充足。', { exact: true }).waitFor();
  await processes.last().locator(':scope > summary').click();
  await processes.last().getByText('df -i', { exact: true }).waitFor();
  text = await order();
  assert.ok(text.indexOf('根分区使用率') < text.indexOf('再看看 inode'));
  assert.ok(text.indexOf('再看看 inode') < text.indexOf('df -i'));
  assert.ok(text.indexOf('df -i') < text.indexOf('inode 使用率为'));
  // A delayed snapshot must not append earlier failed/unknown commands after the answer.
  await page.evaluate(() => {
    const next = structuredClone(window.fixture.timelineSnapshot);
    const taskId = next.conversations[0].id;
    next.conversations[0].status = 'answered';
    next.messages.push({ taskId, role: 'user', entryId: 'late-input', text: '核对失败与重试顺序', createdAt: 700 },
      { taskId, role: 'agent', entryId: 'late-answer', text: '本轮核对结束，保留失败和未知记录。', createdAt: 900 });
    window.fixture.timelineSnapshot = next;
    window.fixture.inject({ type: 'snapshot', value: next });
  });
  const lateTurn = page.locator('[data-turn="message:late-input"]');
  await lateTurn.getByText('本轮核对结束，保留失败和未知记录。', { exact: true }).waitFor();
  await page.evaluate(() => {
    const next = structuredClone(window.fixture.timelineSnapshot);
    const sample = next.operations[0];
    next.operations.push(
      { ...sample, id: 'late-success', preview: 'df -T', createdAt: 830, completedAt: 840 },
      { ...sample, id: 'late-unknown', preview: 'df -k', status: 'unknown', exitCode: undefined, createdAt: 820 },
      { ...sample, id: 'late-failure', preview: 'df --invalid-option', status: 'failed', exitCode: 1, createdAt: 800, completedAt: 810 });
    window.fixture.inject({ type: 'snapshot', value: next });
  });
  await lateTurn.getByText('df --invalid-option', { exact: true }).waitFor();
  await lateTurn.getByText('df -k', { exact: true }).waitFor();
  await lateTurn.getByText('df -T', { exact: true }).waitFor();
  const lateText = await lateTurn.innerText();
  assert.ok(lateText.indexOf('df --invalid-option') < lateText.indexOf('df -k'));
  assert.ok(lateText.indexOf('df -k') < lateText.indexOf('df -T'));
  assert.ok(lateText.indexOf('df -T') < lateText.indexOf('本轮核对结束'), 'Earlier command cards stay before the summary, even when delivered later');
  assert.notEqual(await lateTurn.locator('details[class*="turnProcess"]').getAttribute('open'), null, 'Failures and unknown results are visible without expanding manually');
  await screenshot('late-command-card-timeline.png');
  // Settled subagent badges anchor to the turn in which the agent started; live badges stay pinned at the tail.
  await page.evaluate(() => {
    const next = structuredClone(window.fixture.timelineSnapshot);
    const taskId = next.conversations[0].id;
    const record = (agentId, status, createdAt, extra = {}) => ({ agentId, taskId, briefing: `子代理任务 ${agentId}`,
      targetHostId: 'prod', kind: 'research', status, createdAt, ...extra });
    next.subagentAgents = [
      record('orphan-settled', 'done', 50, { finishedAt: 90 }),
      record('first-turn-agent', 'done', 250, { finishedAt: 260 }),
      record('late-turn-agent', 'done', 830, { finishedAt: 840 }),
      record('live-tail', 'running', 940)
    ];
    next.subagentActions = { 'live-tail': [{ agentId: 'live-tail', taskId, kind: 'command', text: 'df -h', createdAt: 945 }] };
    window.fixture.inject({ type: 'snapshot', value: next });
  });
  const endedCards = page.locator('details[data-subagent-state="ended"]');
  await endedCards.first().waitFor();
  assert.equal(await endedCards.count(), 3, 'Three settled subagent cards render');
  assert.equal(await page.locator('[data-turn="message:disk-input"] details[data-subagent-state="ended"]').count(), 1,
    'A settled card anchors to the turn that spawned it');
  assert.equal(await page.locator('[data-turn="message:inode-input"] details[data-subagent-state="ended"]').count(), 0);
  assert.equal(await page.locator('[data-turn="message:late-input"] details[data-subagent-state="ended"]').count(), 1);
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-turn] details[data-subagent-state="ended"]').length), 2,
    'Only anchored settled cards live inside turns; the pre-history one stays at the tail');
  const liveCard = page.locator('details[data-subagent-state="live"]');
  assert.equal(await liveCard.count(), 1);
  assert.equal(await page.evaluate(() => !!document.querySelector('details[data-subagent-state="live"]')?.closest('[data-turn]')), false,
    'Live subagent cards stay pinned outside any historical turn');
  const lateTurnText = await lateTurn.innerText();
  assert.ok(lateTurnText.indexOf('已完成') < lateTurnText.indexOf('本轮核对结束'), 'The settled card precedes its turn answer');
  await liveCard.locator(':scope > summary').click();
  await liveCard.getByText('df -h', { exact: true }).waitFor();
  await screenshot('subagent-turn-anchoring.png');
  await page.evaluate(() => window.fixture.inject({ type: 'snapshot', value: window.fixture.beforeTimeline }));
}
