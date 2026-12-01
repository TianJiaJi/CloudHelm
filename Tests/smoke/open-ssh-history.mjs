export async function openSshHistory(page) {
  const summary = page.locator('summary').filter({ hasText: 'AI 对话历史' });
  if (!(await summary.evaluate((element) => element.parentElement.open))) await summary.click();
}
