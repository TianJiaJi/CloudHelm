/* global window, document */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { checkSkillSettingsLayout } from './check-skill-settings-layout.mjs';

export async function checkComposer(page, screenshot) {
  const attachment = page.getByRole('button', { name: '添加本地资料', exact: true });
  const attachments = page.getByRole('menu', { name: '添加本地资料', exact: true });
  const composerForm = page.locator('form').filter({ has: attachment });
  const composerBounds = await composerForm.boundingBox();
  const attachmentBounds = await attachment.boundingBox();
  await attachment.click();
  await attachments.waitFor();
  assert.deepEqual(await composerForm.boundingBox(), composerBounds, 'attachment menu does not resize or move the composer');
  assert.deepEqual(await attachment.boundingBox(), attachmentBounds, 'attachment trigger stays in place');
  assert.equal(await attachments.evaluate((element) => element.matches(':popover-open')), true, 'attachment menu uses the top layer');
  const attachmentPopup = await attachments.boundingBox();
  assert.ok(attachmentPopup.y + attachmentPopup.height <= composerBounds.y - 4, 'attachment menu floats above the entire composer');
  assert.ok(Math.abs(attachmentPopup.x - composerBounds.x) < 1, 'attachment menu aligns with the composer left edge');
  await screenshot('composer-attachments.png');
  await page.keyboard.press('Escape');
  await attachments.waitFor({ state: 'hidden' });
  assert.equal(await attachment.evaluate((element) => document.activeElement === element), true, 'Escape restores attachment trigger focus');
  await attachment.click();
  const message = page.getByRole('textbox', { name: '给 AI 的消息' });
  await message.click({ position: { x: (await message.boundingBox()).width - 5, y: 5 } });
  await attachments.waitFor({ state: 'hidden' });
  await attachment.click();
  await attachment.click();
  await attachments.waitFor({ state: 'hidden' });

  await attachment.click();
  const skillBranch = attachments.getByRole('menuitem', { name: '技能', exact: true });
  const skills = page.getByRole('menu', { name: '选择技能' });
  assert.equal(await skills.isVisible(), false, '+ opens only the first menu');
  await skillBranch.hover();
  await skills.waitFor();
  assert.equal(await attachments.isVisible(), true, 'hover keeps the first menu open');
  const base = await attachments.boundingBox(), side = await skills.boundingBox();
  assert.ok(Math.abs(side.x + side.width - base.x) <= 2 || Math.abs(side.x - base.x - base.width) <= 2,
    'submenu opens immediately beside the first menu');
  const skillSearch = skills.getByRole('searchbox', { name: '搜索技能' });
  await skillSearch.hover();
  assert.equal(await skills.isVisible(), true, 'pointer can enter the side menu');
  await skillSearch.fill('no-result');
  await skills.getByText('没有可选技能').waitFor();
  await skillSearch.fill('远程变更');
  await skills.getByRole('menuitem', { name: 'change-safety' }).click();
  const skillChip = page.getByRole('button', { name: '移除技能 change-safety' });
  await skillChip.waitFor();
  await skillChip.click();
  await skillChip.waitFor({ state: 'hidden' });

  await attachment.click();
  await skillBranch.focus();
  await skillBranch.press('ArrowRight');
  await skillSearch.waitFor();
  assert.equal(await skillSearch.evaluate((element) => document.activeElement === element), true, 'keyboard opens and focuses the flyout');
  await skillSearch.press('Escape');
  await skills.waitFor({ state: 'hidden' });
  assert.equal(await attachments.isVisible(), true, 'Escape closes only the second menu');
  assert.equal(await skillBranch.evaluate((element) => document.activeElement === element), true, 'Escape restores the parent row');
  await skillBranch.press('ArrowRight');
  await skills.getByRole('menuitem', { name: '管理技能' }).click();
  const skillSettings = page.getByRole('tabpanel', { name: 'Skills' });
  await checkSkillSettingsLayout(page, skillSettings, screenshot);
  await skillSettings.getByRole('radio', { name: /待审核 1/u }).click();
  await skillSettings.getByRole('button', { name: '审核', exact: true }).click();
  const skillReview = page.getByRole('dialog', { name: '审核技能 · checklist' });
  await skillReview.getByText('先核对变更证据。').waitFor();
  await skillReview.getByText('scripts/check.py', { exact: true }).click();
  await skillReview.getByText('print("fixture")', { exact: true }).waitFor();
  assert.equal(await skillReview.getByRole('button', { name: '批准并发布' }).isEnabled(), false);
  await skillReview.getByRole('checkbox', { name: '我已检查正文及全部附属文件' }).check();
  await skillReview.getByRole('button', { name: '批准并发布' }).click();
  await skillSettings.getByRole('radio', { name: '个人与 AI' }).click();
  await skillSettings.getByText('checklist', { exact: true }).waitFor();
  await skillSettings.getByRole('button', { name: '添加技能包' }).click();
  const uploadSkill = page.getByRole('dialog', { name: '添加技能包' });
  await uploadSkill.getByText('拖放技能文件到这里').waitFor();
  await screenshot('skill-import-dialog.png');
  await page.keyboard.press('Escape');
  await uploadSkill.waitFor({ state: 'hidden' });
  await skillSettings.getByRole('button', { name: '添加技能包' }).click();
  await uploadSkill.getByRole('button', { name: '选择文件' }).click();
  const imported = page.getByRole('dialog', { name: '核对导入的技能' });
  assert.equal(await imported.getByRole('textbox', { name: '技能名称' }).inputValue(), 'imported-guide');
  await imported.getByRole('button', { name: '取消' }).click();

  await skillSettings.getByRole('button', { name: '新建技能' }).click();
  const skillEditor = page.getByRole('dialog', { name: '新建技能', exact: true });
  const skillName = skillEditor.getByRole('textbox', { name: '技能名称' });
  assert.equal(await skillName.evaluate((element) => document.activeElement === element), true);
  await skillEditor.getByRole('button', { name: '填入示例' }).click();
  assert.equal(await skillName.inputValue(), 'release-checklist');
  assert.match(await skillEditor.getByRole('textbox', { name: '指令 Markdown' }).inputValue(), /操作步骤/u);
  await screenshot('skill-editor.png');
  const manual = skillEditor.getByRole('switch', { name: '手动添加' });
  const automatic = skillEditor.getByRole('switch', { name: 'AI 按需选择' });
  await manual.uncheck(); await automatic.uncheck();
  await skillEditor.getByText('两项都关闭时', { exact: false }).waitFor();
  await manual.check();
  const filePicker = skillEditor.locator('input[type="file"]');
  assert.equal(await filePicker.isVisible(), false);
  await skillEditor.getByRole('button', { name: '上传文件' }).waitFor();
  await filePicker.setInputFiles({ name: 'checklist.md', mimeType: 'text/markdown', buffer: Buffer.from('# 规则') });
  assert.equal(await skillEditor.getByRole('textbox', { name: '相对路径' }).inputValue(), 'references/checklist.md');
  const saveSkill = skillEditor.getByRole('button', { name: '保存技能' });
  const viewport = page.viewportSize();
  await page.setViewportSize({ ...viewport, height: 620 });
  const saveBounds = await saveSkill.boundingBox();
  assert.ok(saveBounds && saveBounds.y >= 0 && saveBounds.y + saveBounds.height < 620, 'save stays visible with a scrolling editor');
  await page.setViewportSize(viewport);
  await saveSkill.click();
  await skillEditor.waitFor({ state: 'hidden' });
  const savedDraft = await page.evaluate(() => window.fixture.calls.findLast((call) => call.kind === 'write-skill').input.draft);
  assert.deepEqual(savedDraft.files, [{ path: 'references/checklist.md', content: '# 规则' }]);
  assert.equal(savedDraft.disableModelInvocation, true);
  await page.getByRole('button', { name: '返回终端' }).click();
  await skillSettings.waitFor({ state: 'hidden' });

  await attachment.click();
  await attachments.getByRole('menuitem', { name: 'MCP', exact: true }).hover();
  await page.getByRole('menu', { name: 'MCP 操作' }).getByRole('menuitem', { name: 'MCP 设置' }).click();
  const mcp = page.getByRole('tabpanel', { name: 'MCP' });
  await mcp.getByRole('button', { name: '导入配置' }).click();
  const importer = page.getByRole('dialog', { name: '批量导入 MCP' });
  await importer.getByLabel('原始配置').fill('https://docs.example.com/mcp');
  await importer.getByRole('button', { name: '解析并预览' }).click();
  await importer.getByRole('button', { name: '保存所选（1）' }).click();
  await importer.getByRole('button', { name: '测试已导入项（1）' }).click();
  await importer.getByText(/测试通过/u).waitFor();
  await importer.getByRole('button', { name: '完成' }).click();
  const connector = mcp.getByRole('region', { name: '资料库' });
  await connector.getByRole('button', { name: '详情' }).click();
  await connector.getByRole('checkbox', { name: '允许 search' }).check();
  await connector.getByRole('switch', { name: '启用 资料库' }).check();
  await connector.getByText('可用 · 1 个工具').waitFor();
  await screenshot('mcp-connectors.png');
  await page.getByRole('button', { name: '返回终端' }).click();
  await mcp.waitFor({ state: 'hidden' });
  await attachment.click();
  await attachments.getByRole('menuitem', { name: 'MCP', exact: true }).hover();
  await page.getByRole('menu', { name: 'MCP 操作' }).getByRole('menuitem', { name: /资料库/u }).waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  const trigger = page.getByRole('button', { name: /^对话模型/u });
  const menu = page.getByRole('menu', { name: '对话模型', exact: true });
  await trigger.click();
  const search = menu.getByRole('searchbox', { name: '搜索模型' });
  await search.fill('not-a-real-model');
  await menu.getByText('没有匹配的模型').waitFor();
  await search.fill('sonnet');
  assert.equal(await menu.getByRole('menuitem').count(), 2, 'filtered model and reapply action remain');
  await search.press('Home');
  assert.equal(await search.evaluate((element) => document.activeElement === element), true, 'Home edits search instead of moving menu focus');
  await search.press('ArrowDown');
  assert.equal(await menu.getByRole('menuitem', { name: /Claude Sonnet/u }).evaluate((element) => document.activeElement === element), true);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.equal(await trigger.evaluate((element) => document.activeElement === element), true);

  const permission = page.getByRole('button', { name: /^权限选择/u });
  await permission.click();
  const permissions = page.getByRole('menu', { name: '权限选择', exact: true });
  assert.equal(await permissions.getByRole('menuitem').count(), 3);
  await screenshot('composer-permissions.png');
  await permissions.getByRole('menuitem', { name: /重要操作询问/u }).click();
  await page.getByRole('button', { name: '权限选择，当前 重要操作询问' }).waitFor();
  assert.equal((await page.evaluate(() => window.fixture.calls.filter((call) => call.kind === 'review-mode'))).at(-1).mode, 'ask');
  await page.evaluate(() => {
    window.fixture.restoreReviewMode = window.cloudhelm.updateConversationReviewMode;
    window.cloudhelm.updateConversationReviewMode = async () => { throw new Error('Task runtime is unavailable'); };
  });
  await permission.click();
  await permissions.getByRole('menuitem', { name: /^完全访问/u }).click();
  await page.getByRole('alertdialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '权限选择，当前 重要操作询问' }).waitFor();
  await page.evaluate(() => { window.cloudhelm.updateConversationReviewMode = window.fixture.restoreReviewMode; });
  await permission.click();
  await permissions.getByRole('menuitem', { name: /AI 审核/u }).click();

  await page.getByRole('button', { name: '上下文用量，上下文待统计' }).waitFor();
  await page.evaluate(async () => {
    const task = (await window.cloudhelm.snapshot()).conversations[0];
    window.fixture.inject({ type: 'context-compaction', taskId: task.id, status: 'running' });
  });
  await page.getByRole('button', { name: '上下文用量，正在整理上下文…' }).waitFor();
  await page.evaluate(async () => {
    const task = (await window.cloudhelm.snapshot()).conversations[0];
    window.fixture.inject({ type: 'context-compaction', taskId: task.id, status: 'complete' });
  });
  await page.getByRole('button', { name: '上下文用量，上下文待统计' }).waitFor();
  await page.evaluate(async () => {
    const task = (await window.cloudhelm.snapshot()).conversations[0];
    window.fixture.inject({ type: 'context-usage', taskId: task.id, value: {
      model: { provider: task.provider, modelId: task.modelId }, usedTokens: 32000, contextWindow: 128000,
      request: 2, source: 'estimate', updatedAt: Date.now()
    } });
  });
  const usage = page.getByRole('button', { name: '上下文用量，约剩余 75%' });
  await usage.waitFor();
  await usage.click();
  const detail = page.getByRole('menu', { name: '上下文用量', exact: true });
  await detail.getByText(/32,000 \/ 128,000 tokens/u).waitFor();
  await screenshot('composer-context.png');
  await page.keyboard.press('Escape');
  await trigger.click();
  await menu.getByRole('menuitem', { name: /Custom reasoning model/u }).click();
  await page.getByRole('button', { name: '上下文用量，上下文待统计' }).waitFor();
  await page.evaluate(async () => {
    const task = (await window.cloudhelm.snapshot()).conversations[0];
    window.fixture.inject({ type: 'context-usage', taskId: task.id, value: {
      model: { provider: task.provider, modelId: task.modelId }, usedTokens: 32000, contextWindow: 128000,
      request: 3, source: 'provider', updatedAt: Date.now()
    } });
  });
  await page.getByRole('button', { name: '上下文用量，剩余 75%' }).waitFor();
  await page.evaluate(async () => {
    const task = (await window.cloudhelm.snapshot()).conversations[0];
    window.fixture.inject({ type: 'context-usage', taskId: task.id, value: {
      model: { provider: task.provider, modelId: task.modelId }, usedTokens: 32000, contextWindow: 128000,
      request: 3, source: 'provider', updatedAt: Date.now(),
      budget: { contextWindow: 128000, usedTokens: 32000, outputReserve: 16000, safetyMargin: 2048, availableInput: 77952, source: 'provider' }
    } });
  });
  await page.getByRole('button', { name: '上下文用量，可输入 61%' }).click();
  await page.getByRole('menu', { name: '上下文用量', exact: true }).getByText(/输出预留 16,000 · 安全余量 2,048/u).waitFor();
  await screenshot('composer-input-budget.png');
  await page.keyboard.press('Escape');

  const panel = page.locator('[class*="agentPanel"]').first();
  const resizer = page.getByRole('separator', { name: '调整 AI 助手宽度' });
  for (const theme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [330, 400, 620]) {
      const bounds = await resizer.boundingBox();
      const current = (await panel.boundingBox()).width;
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 100);
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width / 2 + current - width, bounds.y + 100);
      await page.mouse.up();
      assert.ok(Math.abs((await panel.boundingBox()).width - width) < 2);
      const composer = page.locator('[class*="composerWrap"]').first();
      assert.equal(await composer.evaluate((element) => element.scrollWidth > element.clientWidth), false, 'composer stays inside narrow panel');
      await screenshot(`composer-${theme}-${width}.png`);
      await trigger.click();
      const popup = await menu.boundingBox();
      assert.ok(popup && popup.x >= 0 && popup.y >= 0 && popup.x + popup.width <= page.viewportSize().width);
      await screenshot(`composer-models-${theme}-${width}.png`);
      await page.keyboard.press('Escape');
    }
  }
  await trigger.click();
  await menu.getByRole('menuitem', { name: /Claude Sonnet/u }).click();
  await page.emulateMedia({ colorScheme: 'dark' });
  const bounds = await resizer.boundingBox();
  const current = (await panel.boundingBox()).width;
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 100);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + current - 400, bounds.y + 100);
  await page.mouse.up();
}
