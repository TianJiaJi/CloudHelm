/* global window, document, getComputedStyle */
import assert from 'node:assert/strict';

export async function checkTerminalLayout(page, screenshot) {
  const originalViewport = page.viewportSize();
  for (const agent of [false, true]) {
    await page.getByRole('button', { name: agent ? '打开 AI 专用终端' : '生产服务器 · 人工 · 已绑定', exact: true }).click();
    for (const viewport of [{ width: 1440, height: 820 }, { width: 980, height: 640 }, { width: 1440, height: 1100 }]) {
      await page.setViewportSize(viewport);
      // ResizeObserver + xterm's render frame settle after setViewportSize returns.
      await page.waitForFunction(() => {
        const holder = [...document.querySelectorAll('[aria-label="SSH terminal"]')].find((element) => element.clientHeight);
        const screen = holder?.querySelector('.xterm-screen');
        if (!holder || !screen) return false;
        const bounds = holder.getBoundingClientRect();
        const grid = screen.getBoundingClientRect();
        const padding = getComputedStyle(holder);
        const resize = window.fixture.calls.filter((call) => call.kind === 'resize').at(-1);
        return resize && grid.bottom <= bounds.bottom - parseFloat(padding.paddingBottom) + 1
          && grid.right <= bounds.right - parseFloat(padding.paddingRight) + 1
          && Math.abs(grid.bottom - (bounds.bottom - parseFloat(padding.paddingBottom))) < 24
          && resize.rows === holder.querySelector('.xterm-rows')?.children.length;
      });
      await page.evaluate(() => {
        const resize = window.fixture.calls.filter((call) => call.kind === 'resize').at(-1);
        window.fixture.inject({ type: 'terminal-data', terminalId: resize.id,
          data: `\u001b[2J\u001b[H${Array.from({ length: 250 }, (_, index) => `output line ${index}\r\n`).join('')}CLOUDHELM_LAST_PROMPT> ` });
      });
      await page.waitForFunction(() => [...document.querySelectorAll('.xterm-rows')].some((element) => element.clientHeight && element.textContent.includes('CLOUDHELM_LAST_PROMPT>')));
      const dimensions = await page.locator('[aria-label="SSH terminal"]:visible').evaluate((holder) => {
        const bounds = holder.getBoundingClientRect();
        const padding = getComputedStyle(holder);
        const screen = holder.querySelector('.xterm-screen').getBoundingClientRect();
        const row = [...holder.querySelectorAll('.xterm-rows > div')].find((element) => element.textContent.includes('CLOUDHELM_LAST_PROMPT>'));
        const prompt = row.getBoundingClientRect();
        return { bottom: bounds.bottom - parseFloat(padding.paddingBottom), right: bounds.right - parseFloat(padding.paddingRight),
          screenBottom: screen.bottom, screenRight: screen.right, promptBottom: prompt.bottom,
          rows: holder.querySelector('.xterm-rows').children.length,
          resize: window.fixture.calls.filter((call) => call.kind === 'resize').at(-1),
          hit: holder.contains(document.elementFromPoint(prompt.x + 8, prompt.bottom - 2)) };
      });
      assert.ok(dimensions.screenBottom <= dimensions.bottom + 1, `Terminal screen must fit above the bottom padding: ${JSON.stringify(dimensions)}`);
      assert.ok(dimensions.screenRight <= dimensions.right + 1, 'Terminal columns must fit inside the right padding');
      assert.ok(dimensions.promptBottom <= dimensions.bottom + 1 && dimensions.hit, 'The final prompt must be fully visible and hit-testable');
      assert.equal(dimensions.resize.rows, dimensions.rows, 'SSH PTY receives the rendered row count');
    }
    await screenshot(agent ? 'terminal-agent-last-line.png' : 'terminal-human-last-line.png');
    await page.locator('[aria-label="SSH terminal"]:visible .xterm-viewport').evaluate((viewport) => { viewport.scrollTop = 0; });
    await page.evaluate(() => {
      const resize = window.fixture.calls.filter((call) => call.kind === 'resize').at(-1);
      window.fixture.inject({ type: 'terminal-data', terminalId: resize.id,
        data: `${Array.from({ length: 40 }, (_, index) => `continued line ${index}\r\n`).join('')}CLOUDHELM_FOLLOW_PROMPT> ` });
    });
    await page.waitForFunction(() => {
      const holder = [...document.querySelectorAll('[aria-label="SSH terminal"]')].find((element) => element.clientHeight);
      const viewport = holder?.querySelector('.xterm-viewport');
      return !!viewport && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 2
        && holder?.querySelector('.xterm-rows')?.textContent.includes('CLOUDHELM_FOLLOW_PROMPT>');
    });
  }
  await page.setViewportSize(originalViewport);
  await checkPipeDisplay(page, screenshot);
}

async function checkPipeDisplay(page, screenshot) {
  const human = page.getByRole('button', { name: '生产服务器 · 人工 · 已绑定', exact: true });
  const agent = page.getByRole('button', { name: '打开 AI 专用终端', exact: true });
  const rows = page.locator('[aria-label="SSH terminal"]:visible .xterm-rows > div');
  const diskLine = 'devtmpfs     893M     0  893M   0% /dev';
  const tempLine = 'tmpfs        910M     0  910M   0% /dev/shm';
  const liveLine = 'tmpfs        910M   11M  899M   2% /run';
  const waitForRow = async (line) => {
    await page.waitForFunction((text) => [...document.querySelectorAll('.xterm-rows > div')]
      .some((row) => row.clientHeight && row.textContent.replaceAll('\u00a0', ' ').trimEnd() === text), line);
  };
  await human.click();
  await page.evaluate(({ diskLine, tempLine }) => {
    const emit = (data, mode) => window.fixture.inject({ type: 'terminal-data', terminalId: 'agent1', data, mode });
    emit('\u001b[2J\u001b[H');
    emit(`Filesystem   Size  Used Avail Use% Mounted on\n${diskLine}\r`, 'pipe');
    emit(`\n\u001b[32m${tempLine}\u001b[0m\n`, 'pipe');
  }, { diskLine, tempLine });
  await agent.click();
  await waitForRow(diskLine);
  await waitForRow(tempLine);
  await page.evaluate((line) => window.fixture.inject({ type: 'terminal-data', terminalId: 'agent1', mode: 'pipe', data: `${line}\n` }), liveLine);
  await waitForRow(liveLine);
  await screenshot('terminal-ai-aligned-output.png');
  await human.click();
  await agent.click();
  await waitForRow(liveLine);
  // A raw PTY LF intentionally keeps the current cursor column, including
  // after an AI command used pipe output in the same terminal.
  await page.evaluate(() => window.fixture.inject({ type: 'terminal-data', terminalId: 'agent1', data: '\u001b[HABCDE\nPTY_MARKER' }));
  await page.waitForFunction(() => [...document.querySelectorAll('.xterm-rows')].some((element) => element.clientHeight && element.textContent.includes('PTY_MARKER')));
  const seen = await rows.allTextContents();
  assert.equal(seen.find((row) => row.includes('PTY_MARKER'))?.indexOf('PTY_MARKER'), 5);
  await human.click();
}
