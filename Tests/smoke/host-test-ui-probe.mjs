/* global window */
import assert from 'node:assert/strict';

export async function checkHostTestControls(page, dialog) {
  await page.evaluate(() => {
    window.fixture.originalHostTest = window.cloudhelm.testHostConnection;
    window.cloudhelm.testHostConnection = async (input) => {
      window.fixture.lastHostTest = input;
      return new Promise((resolve) => { window.fixture.resolveHostTest = resolve; });
    };
  });
  const test = dialog.getByRole('button', { name: '测试连接', exact: true });
  const port = dialog.getByLabel('端口', { exact: true });
  await port.fill(''); assert.equal(await port.inputValue(), '', 'Deleting the port must not insert zero');
  await test.click();
  assert.equal(await page.evaluate(() => window.fixture.lastHostTest), undefined, 'An empty port cannot test using a stale saved number');
  await port.pressSequentially('2222'); assert.equal(await port.inputValue(), '2222');
  await port.fill('22');
  await dialog.getByLabel('服务器地址').fill('draft.example.test');
  await test.click();
  await dialog.getByRole('status').filter({ hasText: '正在探测 SSH 服务' }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '保存', exact: true }).isDisabled(), true);
  assert.equal(await dialog.getByLabel('服务器地址').isDisabled(), true);
  assert.equal(await page.evaluate(() => window.fixture.lastHostTest.host.address), 'draft.example.test');
  assert.equal(await page.evaluate(() => window.fixture.savedHost), undefined, 'Testing must not save the draft');
  assert.equal(await page.evaluate(() => window.fixture.lastHostTest.host.username), undefined, 'A probe does not need a username');
  await page.evaluate(() => window.fixture.resolveHostTest({ status: 'success', latencyMs: 42, hostKey: 'unknown' }));
  await dialog.getByRole('status').filter({ hasText: 'SSH 服务可达' }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '已核对，继续测试' }).count(), 0);
  assert.equal(await page.evaluate(() => window.fixture.savedHost), undefined);
  await test.click();
  await page.evaluate(() => window.fixture.resolveHostTest({ status: 'failed', code: 'network', stage: 'host' }));
  await dialog.getByRole('alert').filter({ hasText: '无法建立 SSH 连接' }).waitFor();
  await page.evaluate(() => { window.cloudhelm.testHostConnection = window.fixture.originalHostTest; });
}
