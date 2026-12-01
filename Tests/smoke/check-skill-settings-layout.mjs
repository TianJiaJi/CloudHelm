/* global window, document, getComputedStyle */
import assert from 'node:assert/strict';

export async function checkSkillSettingsLayout(page, panel, screenshot) {
  const viewport = page.viewportSize();
  await page.evaluate(() => {
    window.fixture.originalLayoutSkills = window.cloudhelm.listSkills;
    window.cloudhelm.listSkills = async () => Array.from({ length: 10 }, (_, index) => ({
      id: `long-skill-${index}-abcdefghijklmnopqrstuvwxyz`, version: 1, digest: 'f'.repeat(64), enabled: true,
      description: index % 2 ? 'Use this skill to investigate a service without automatically changing configuration. '.repeat(6)
        : '用于主机故障排查与运维诊断，只读观察并记录证据，不自动修改配置。'.repeat(16)
    }));
  });
  try {
    await panel.getByRole('button', { name: '刷新技能', exact: true }).click();
    await panel.getByRole('radio', { name: '全部 10', exact: true }).waitFor();
    for (const width of [1920, 1024, 760]) {
      await page.setViewportSize({ width, height: 1000 });
      const layout = await panel.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const list = element.querySelector('[aria-label="已发布技能"]');
        const heading = element.querySelector('h2').getBoundingClientRect();
        const search = element.querySelector('input[type="search"]').getBoundingClientRect();
        const listRect = list.getBoundingClientRect();
        return {
          overflow: element.scrollWidth - element.clientWidth,
          listOverflow: list.scrollWidth - list.clientWidth,
          documentOverflow: document.documentElement.scrollWidth - window.innerWidth,
          inset: heading.left - rect.left,
          searchOffset: search.left - heading.left,
          listOffset: listRect.left - heading.left,
          rightInset: rect.right - listRect.right,
          filters: [...element.querySelectorAll('[role="radio"]')].map((button) => ({
            height: button.getBoundingClientRect().height, fontSize: Number.parseFloat(getComputedStyle(button).fontSize)
          })),
          actions: [...list.querySelectorAll('button, input[role="switch"]')].map((control) => {
            const box = control.getBoundingClientRect();
            return box.left >= rect.left && box.right <= rect.right;
          })
        };
      });
      assert.ok(layout.overflow <= 1 && layout.listOverflow <= 1 && layout.documentOverflow <= 1, JSON.stringify({ width, ...layout }));
      assert.ok(Math.abs(layout.inset) <= 1 && Math.abs(layout.listOffset) <= 1 && Math.abs(layout.searchOffset) <= 1,
        `title, search and list align to settings content at ${width}px`);
      assert.ok(layout.rightInset >= 0 && layout.rightInset < 24, `list fills available width at ${width}px`);
      assert.ok(layout.filters.every(({ height, fontSize }) => height >= 30 && fontSize >= 12), 'filters are readable and easy to click');
      assert.ok(layout.actions.every(Boolean), `all row actions remain within the panel at ${width}px`);
      await screenshot(`skills-layout-${width}.png`);
    }
    await panel.getByRole('radio', { name: /待审核/u }).click();
    await panel.getByRole('button', { name: '审核', exact: true }).waitFor();
    assert.ok(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
    await panel.getByRole('radio', { name: '全部 10', exact: true }).click();
  } finally {
    await page.evaluate(() => { window.cloudhelm.listSkills = window.fixture.originalLayoutSkills; });
    await page.setViewportSize(viewport);
    await panel.getByRole('button', { name: '刷新技能', exact: true }).click();
    await panel.getByRole('radio', { name: '全部 1', exact: true }).waitFor();
  }
}
