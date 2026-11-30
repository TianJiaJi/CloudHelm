import { expect, it } from 'vitest';
import { createReadSkillTool } from '../../../apps/desktop/src/worker/read-skill-tool.js';

const skills = [{ id: 'deploy-check', description: '部署前核对清单', body: '# Deploy\n按清单逐项核对。' },
  { id: 'incident-discipline', description: '事件纪律', body: '先观察后处置。' }];

it('serves the full body of a listed skill without error', async () => {
  const tool = createReadSkillTool(() => skills);
  const result = await tool.execute('call-1', { id: 'deploy-check' });
  expect(result.isError).toBeUndefined();
  expect(result.content[0]!.text).toContain('deploy-check');
  expect(result.content[0]!.text).toContain('部署前核对清单');
  expect(result.content[0]!.text).toContain('# Deploy');
});

it('reports unknown ids with the current index and stays replay-safe', async () => {
  const tool = createReadSkillTool(() => skills);
  const result = await tool.execute('call-2', { id: 'missing' });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain('missing');
  expect(result.content[0]!.text).toContain('deploy-check');
  expect(result.content[0]!.text).toContain('incident-discipline');
  expect(tool.replay).toBe('never');
  expect(tool.name).toBe('read_skill');
});

it('truncates defensively when a snapshot body exceeds the disclosure budget', async () => {
  const tool = createReadSkillTool(() => [{ id: 'big', description: '超长', body: 'x'.repeat(32 * 1024 + 16) }]);
  const result = await tool.execute('call-3', { id: 'big' });
  expect(result.content[0]!.text).toContain('已截断');
  expect(result.content[0]!.text.length).toBeLessThan(32 * 1024 + 1024);
});

it('appends the attachment manifest without inlining file content', async () => {
  const tool = createReadSkillTool(() => [{ id: 'with-files', description: '带附属文件', body: '# 正文', files: [
    { path: 'scripts/run.py', content: 'print("inline-marker")' }] }]);
  const result = await tool.execute('call-6', { id: 'with-files' });
  expect(result.content[0]!.text).toContain('附属文件');
  expect(result.content[0]!.text).toContain('- scripts/run.py');
  expect(result.content[0]!.text).not.toContain('print("inline-marker")');
});

it('reacts to snapshot updates between calls', async () => {
  let current = skills;
  const tool = createReadSkillTool(() => current);
  const loaded = await tool.execute('call-4', { id: 'deploy-check' });
  expect(loaded.isError).toBeUndefined();
  expect(loaded.content[0]!.text).toContain('# Deploy');
  current = [];
  const removed = await tool.execute('call-5', { id: 'deploy-check' });
  expect(removed.isError).toBe(true);
});
