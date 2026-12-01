/* Layout switch roundtrip, agent-mode shortcuts, reload restore and the appearance section. Fake fixture only. */
/* global window, document */
import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const desktopRequire = createRequire(path.join(root, 'apps/desktop/package.json'));
const output = path.join(root, '.cache/layout-switch-smoke');
await mkdir(output, { recursive: true });
const server = await createServer({
  root: path.join(root, 'Tests/smoke/ui-fixture'), configFile: false, cacheDir: path.join(root, '.cache/ui-smoke-vite'),
  server: { host: '127.0.0.1', port: 0, fs: { allow: [root] } },
  esbuild: { jsx: 'automatic' },
  resolve: { alias: {
    react: path.dirname(desktopRequire.resolve('react/package.json')),
    'react-dom': path.dirname(desktopRequire.resolve('react-dom/package.json'))
  } }
});
await server.listen();
let browser;
let page;
const screenshot = (name) => page.screenshot({ path: path.join(output, name), animations: 'disabled' });
const lastCall = (kind) => page.evaluate((callKind) => window.fixture.calls.filter((call) => call.kind === callKind).at(-1), kind);
const sameSpot = (a, b) => Math.abs(a.x - b.x) <= 0.5 && Math.abs(a.y - b.y) <= 0.5;

async function checkPreservedWorkspace() {
  const switcher = page.getByRole('radiogroup', { name: '界面布局模式' });
  const composer = page.getByRole('textbox', { name: '给 AI 的消息' });
  await page.getByRole('button', { name: /生产服务器 ubuntu@/ }).click();
  const xterm = page.locator('.xterm:visible');
  await xterm.evaluate((element) => { window.fixture.terminalNode = element; });
  await xterm.getByText(/Welcome to Ubuntu/).waitFor();
  await page.getByRole('button', { name: '查找终端输出', exact: true }).click();
  const find = page.getByRole('textbox', { name: '查找终端输出', exact: true });
  await find.fill('no-match-fixture');
  await page.getByText('无匹配', { exact: true }).waitFor();
  await find.fill('Ubuntu');
  await page.getByText('无匹配', { exact: true }).waitFor({ state: 'hidden' });
  await find.press('Escape');
  assert.equal(await find.count(), 0);
  assert.equal(await lastCall('input'), undefined, '查找终端回滚区不向 SSH 发送输入');
  await composer.fill('跨模式的草稿');
  await composer.evaluate((element) => { window.fixture.composerNode = element; });
  await screenshot('ssh-connected.png');

  await page.getByRole('button', { name: '文件', exact: true }).click();
  await page.getByRole('button', { name: /service 文件夹/ }).dblclick();
  const pathInput = page.getByRole('textbox', { name: '远程目录' });
  await page.getByRole('button', { name: /service 文件夹/ }).waitFor();
  await pathInput.fill('./尚未提交的路径');
  await pathInput.evaluate((element) => { window.fixture.pathNode = element; });
  const fileCalls = (await lastCall('list-remote')).path;
  assert.equal(fileCalls, './service');
  const countReads = () => page.evaluate(() => window.fixture.calls.filter((call) => call.kind === 'list-remote').length);
  const readsBefore = await countReads();
  const terminalTab = page.getByRole('button', { name: '生产服务器 · 人工 · 已绑定', exact: true });
  await terminalTab.click();
  assert.ok(await xterm.evaluate((element) => element === window.fixture.terminalNode), '切回终端标签不应重建 xterm');
  await page.getByRole('button', { name: '生产服务器 · 文件', exact: true }).click();
  assert.equal(await pathInput.inputValue(), './尚未提交的路径');
  assert.equal(await countReads(), readsBefore, '切回文件标签不应立即重读目录');

  await switcher.getByRole('radio', { name: 'SSH' }).press('ArrowRight');
  await page.getByRole('complementary', { name: '主机与对话树' }).waitFor();
  assert.ok(await pathInput.evaluate((element) => element === window.fixture.pathNode), 'Agent 共用原来的文件页');
  assert.equal(await pathInput.inputValue(), './尚未提交的路径');
  assert.ok(await composer.evaluate((element) => element === window.fixture.composerNode), '切换模式不应重建编辑器');
  assert.equal(await composer.textContent(), '跨模式的草稿');
  assert.equal(await countReads(), readsBefore, '切换布局不应立即重读目录');
  const mode = page.locator('#root [data-mode="agent"]:not([role])');
  assert.match(await mode.evaluate((element) => window.getComputedStyle(element).animationName), /mode-reveal/u);
  await page.getByRole('button', { name: '终端', exact: true }).click();
  assert.ok(await xterm.evaluate((element) => element === window.fixture.terminalNode), 'Agent 抽屉共用同一 xterm');
  await page.getByRole('button', { name: '收起终端抽屉' }).click();
  const search = page.getByRole('textbox', { name: '搜索主机与对话' });
  await search.fill('生产');
  await page.getByRole('button', { name: '展开 生产服务器' }).click();
  await switcher.getByRole('radio', { name: 'SSH' }).click();
  assert.ok(await pathInput.evaluate((element) => element === window.fixture.pathNode));
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.locator('#model-base-url').fill('https://fixture.example/v1');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await switcher.getByRole('radio', { name: 'Agent' }).click();
  assert.equal(await mode.evaluate((element) => window.getComputedStyle(element).animationName), 'none');
  assert.equal(await page.locator('#model-base-url').inputValue(), 'https://fixture.example/v1');
  await page.getByRole('button', { name: '返回终端' }).click();
  await page.getByRole('button', { name: '放弃更改' }).click();
  assert.equal(await search.inputValue(), '生产');
  await page.getByRole('button', { name: '折叠 生产服务器' }).click();
  await search.fill('');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await switcher.getByRole('radio', { name: 'SSH' }).click();
  await page.getByRole('button', { name: '上传本地文件' }).click();
  await page.getByText('fixture.txt · 已上传', { exact: true }).waitFor();
  await screenshot('ssh-sftp.png');
  assert.deepEqual(await lastCall('sftp-upload'), { kind: 'sftp-upload', hostId: 'prod', directory: './service' }, '上传只投递到已打开的目录，不使用未提交的地址栏');
  await page.getByRole('button', { name: '关闭 生产服务器 · 文件' }).click();
  await terminalTab.click();
  assert.ok(await xterm.evaluate((element) => element === window.fixture.terminalNode));
}

try {
  browser = await chromium.launch({ headless: true, ...(process.env.CLOUDHELM_SMOKE_BROWSER_CHANNEL ? { channel: process.env.CLOUDHELM_SMOKE_BROWSER_CHANNEL } : {}) });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark',
    deviceScaleFactor: Number(process.env.CLOUDHELM_SMOKE_DEVICE_SCALE_FACTOR ?? 1) });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`);
  const switcher = page.getByLabel('界面布局模式');

  // Fresh start lands on the SSH layout; the drawer and its shortcut stay inert here.
  await page.getByText('远程主机').waitFor();
  const drawer = page.getByRole('region', { name: '终端抽屉' });
  assert.equal(await drawer.count(), 0, 'SSH 模式不应显示终端抽屉');
  await page.keyboard.press('Control+j');
  await page.waitForTimeout(150);
  assert.equal(await drawer.count(), 0, 'Ctrl+J 在 SSH 模式必须被布局守卫拦下');
  const sshSpot = await switcher.boundingBox();
  await page.getByRole('textbox', { name: '给 AI 的消息' }).waitFor();
  await screenshot('ssh-home.png');
  await checkPreservedWorkspace();
  await page.getByText('AI 对话历史', { exact: false }).filter({ visible: true }).click();
  await page.getByRole('button', { name: '新的自由对话' }).click();

  // Create state worth preserving: a selected conversation in the history list.
  await page.getByRole('textbox', { name: '给 AI 的消息' }).fill('梳理磁盘占用');
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.locator('button[class*="historyRow"][class*="selected"]', { hasText: '梳理磁盘占用' }).waitFor();
  await page.evaluate(async () => {
    const snapshot = await window.cloudhelm.snapshot();
    snapshot.messages.push({ taskId: snapshot.conversations[0].id, role: 'agent', createdAt: Date.now(), text: '下面是用于测试滚动位置的回复。\n\n'.repeat(120) });
    window.fixture.inject({ type: 'snapshot', value: snapshot });
  });
  const transcript = page.locator('[class*="agentScroll"]:visible');
  await transcript.evaluate((element) => { window.fixture.transcriptNode = element; element.scrollTop = 80; });
  await page.getByRole('button', { name: '回到最新' }).waitFor();

  // Switching to Agent renders the host tree, persists the mode and keeps the
  // switcher at identical coordinates; selection survives the switch.
  await switcher.getByText('Agent', { exact: true }).click();
  await page.getByRole('complementary', { name: '主机与对话树' }).waitFor();
  assert.equal((await lastCall('layout')).settings.mode, 'agent', '切换布局必须持久化为 agent');
  assert.ok(sameSpot(await switcher.boundingBox(), sshSpot), '布局开关在两种布局下必须处于同一坐标');
  await page.locator('span[class*="crumb"] strong', { hasText: '梳理磁盘占用' }).waitFor();
  assert.ok(await transcript.evaluate((element) => element === window.fixture.transcriptNode && Math.abs(element.scrollTop - 80) <= 1), '切换布局保留正在阅读的位置');
  // Agent-mode defaults: the terminal drawer starts retracted and hosts in the
  // tree start collapsed.
  assert.equal(await drawer.count(), 0, 'Agent 模式的终端抽屉应默认收起');
  await page.getByRole('button', { name: '展开 生产服务器' }).waitFor();

  // Agent-mode shortcuts: Ctrl+J toggles the drawer, Ctrl+K focuses the tree
  // search, Ctrl+N starts a new conversation.
  await page.keyboard.press('Control+j');
  await drawer.waitFor();
  // The center column must carry the assistant panel surface so panel-scoped
  // rules (floating 回到最新 pill, suggestion and plan-toggle styling) apply.
  await page.locator('div[class*="stream"][class*="panel"]').first().waitFor();
  await page.keyboard.press('Control+j');
  await drawer.waitFor({ state: 'hidden' });
  await page.keyboard.press('Control+k');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '搜索主机与对话', 'Ctrl+K 应聚焦主机树搜索框');
  await page.keyboard.press('Control+n');
  await page.locator('span[class*="crumb"] strong', { hasText: '新对话' }).waitFor();

  // Round-trip back to SSH: the conversation survives and the switcher holds still.
  await switcher.getByText('SSH', { exact: true }).click();
  await page.getByText('远程主机').waitFor();
  await page.locator('button[class*="historyRow"]', { hasText: '梳理磁盘占用' }).waitFor();
  assert.ok(sameSpot(await switcher.boundingBox(), sshSpot), '往返后布局开关坐标必须保持不变');

  // A reload after switching to Agent restores the layout through the same
  // persisted chain the real preload provides (fixture: sessionStorage).
  await switcher.getByText('Agent', { exact: true }).click();
  await page.getByRole('complementary', { name: '主机与对话树' }).waitFor();
  await page.reload();
  await page.getByRole('complementary', { name: '主机与对话树' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.layout), 'agent', '重载后必须恢复 Agent 布局');
  await screenshot('agent-restored.png');

  // Settings appearance section: switching to light applies immediately and persists.
  await page.getByRole('button', { name: '设置' }).click();
  await page.getByRole('tab', { name: '软件设置' }).click();
  await page.getByRole('tab', { name: '外观' }).click();
  await page.getByRole('radiogroup', { name: '外观模式' }).locator('button', { hasText: '固定使用浅色配色' }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  assert.equal((await lastCall('appearance')).settings.mode, 'light', '外观偏好必须持久化为 light');
  await screenshot('agent-appearance-light.png');
  assert.equal(await page.getByRole('region', { name: '调试与离线回放' }).count(), 0, '外观中不再放置调试回放');
  await page.getByRole('tab', { name: '开发调试', exact: true }).click();
  await page.getByRole('button', { name: '开始新采集' }).click();
  assert.equal((await lastCall('debug-diagnostics')).action, 'capture');
  await page.getByRole('button', { name: '添加复现标记' }).click();
  await page.getByRole('button', { name: /capture\.reproduction/u }).waitFor();
  const securityTrace = page.getByRole('switch', { name: /安全与交互事件/u });
  await securityTrace.click();
  assert.equal((await lastCall('debug-diagnostics')).action, 'security-on');
  await page.getByRole('searchbox', { name: '按事件或关联 ID 搜索' }).fill('reproduction');
  assert.equal(await page.getByRole('button', { name: /capture\.start/u }).count(), 0);
  await screenshot('debug-settings-light.png');
  await securityTrace.click();
  assert.equal((await lastCall('debug-diagnostics')).action, 'security-off');
  await page.getByRole('radio', { name: '详细回放' }).click();
  await page.getByRole('region', { name: '调试与离线回放' }).waitFor();
  await page.getByRole('button', { name: '返回终端' }).click();
  await page.locator('span[class*="crumb"] strong', { hasText: '新对话' }).waitFor();
  await screenshot('agent-home-light.png');

  assert.deepEqual(errors, []);
  console.log(`Layout switch smoke passed. Fake fixture only; screenshots: ${output}`);
} catch (error) {
  if (page && !page.isClosed()) await screenshot('failure.png').catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
