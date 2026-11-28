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
      { taskId, role: 'user', text: '检查这台服务器的磁盘占用', createdAt: 100 },
      { taskId, role: 'agent', text: '我会检查文件系统使用情况。', createdAt: 200 }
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
    next.messages.push({ taskId: next.conversations[0].id, role: 'agent',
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
    next.messages.push({ taskId, role: 'user', text: '再看看 inode', createdAt: 400 },
      { taskId, role: 'agent', text: 'inode 使用率为 3%，目前充足。', createdAt: 600 });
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
  await page.evaluate(() => window.fixture.inject({ type: 'snapshot', value: window.fixture.beforeTimeline }));
}
