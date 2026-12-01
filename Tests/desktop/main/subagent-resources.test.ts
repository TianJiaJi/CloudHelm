import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '@cloudhelm/adapters';
import { validateSubagentResources } from '@cloudhelm/core';
import { subagentResourceSnapshot } from '../../../apps/desktop/src/main/subagent-resources.js';
import { McpSettingsAuthority } from '../../../apps/desktop/src/main/mcp-settings.js';
import { writePersonalSkill } from '../../../apps/desktop/src/main/skill-drafts.js';
import { listSkills, setSkillEnabled } from '../../../apps/desktop/src/main/skill-settings.js';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
let store: SqliteStore;
beforeEach(() => { store = new SqliteStore(':memory:'); });
afterEach(() => store.close());

describe('subagent resource snapshot', () => {
  it('includes only ready MCP connectors and the reviewed tool digest', async () => {
    const authority = new McpSettingsAuthority(store, async () => [{ name: 'readDocs', inputSchema: { type: 'object' },
      readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true }]);
    const [docs] = await authority.update({ kind: 'add', draft: { label: 'Docs', kind: 'http', url: 'https://docs.example.com/mcp' } });
    await authority.update({ kind: 'add', draft: { label: 'Hidden', kind: 'http', url: 'https://hidden.example.com/mcp' } });
    await authority.update({ kind: 'add', draft: { label: 'Runner', kind: 'stdio', command: 'npx', args: ['-y', 'docs-mcp'] } });
    await authority.update({ kind: 'enabled', id: docs!.id, enabled: true });
    expect(subagentResourceSnapshot(store).mcpServers).toEqual([]);
    const tested = (await authority.update({ kind: 'discover', id: docs!.id })).find(({ id }) => id === docs!.id)!;
    const { name, digest } = tested.tools[0]!;
    await authority.update({ kind: 'allow', id: docs!.id, name, digest, enabled: true });
    const snapshot = subagentResourceSnapshot(store);
    expect(snapshot.mcpServers).toEqual([{ id: docs!.id, label: 'Docs', kind: 'http', url: 'https://docs.example.com/mcp',
      toolApprovals: [{ name, digest }] }]);
  });

  it('carries the enabled bundled catalog plus published personal skills', () => {
    writePersonalSkill(store, { id: 'night-audit', description: '夜间审计流程', body: '逐项核对备份与告警。' }, () => false);
    const snapshot = subagentResourceSnapshot(store);
    const skills = new Map(snapshot.skills.map((skill) => [skill.id, skill]));
    expect(skills.has('change-safety')).toBe(true);
    expect(skills.has('incident-discipline')).toBe(true);
    expect(skills.get('night-audit')).toMatchObject({ id: 'night-audit', description: '夜间审计流程' });
    for (const skill of snapshot.skills) {
      expect(Object.keys(skill).sort()).toEqual(['body', 'description', 'id']); // closed-world skill documents
    }
  });

  it('carries published skill attachments in the snapshot for workspace materialization', () => {
    writePersonalSkill(store, { id: 'with-files', description: '带附属文件的技能', body: '正文。',
      files: [{ path: 'scripts/run.py', content: 'print("ok")\n' }] }, () => false);
    const skill = subagentResourceSnapshot(store).skills.find((item) => item.id === 'with-files')!;
    expect(skill.files).toEqual([{ path: 'scripts/run.py', content: 'print("ok")\n' }]);
  });

  it('excludes disabled skills', () => {
    writePersonalSkill(store, { id: 'night-audit', description: '夜间审计流程', body: '逐项核对备份与告警。' }, () => false);
    const [view] = listSkills(store).filter((skill) => skill.id === 'night-audit');
    setSkillEnabled(store, view, false);
    const ids = subagentResourceSnapshot(store).skills.map((skill) => skill.id);
    expect(ids).toContain('change-safety'); // untouched preference keeps defaults enabled
    expect(ids).not.toContain('night-audit');
  });

  it('keeps all bundled and 48 personal skills within the validated runtime snapshot', () => {
    for (let index = 0; index < 48; index++) {
      writePersonalSkill(store, { id: `personal-${index}`, description: 'A personal workflow', body: 'Follow the user request.' }, () => false);
    }
    const snapshot = subagentResourceSnapshot(store);
    expect(snapshot.skills).toHaveLength(58);
    expect(() => validateSubagentResources(snapshot)).not.toThrow();
    const bundled = listSkills(store).filter(({ source }) => !source);
    expect(bundled).toHaveLength(10);
    expect(bundled.every(({ enabled }) => enabled)).toBe(true);
    const health = bundled.find(({ id }) => id === 'host-health-check')!;
    setSkillEnabled(store, health, false);
    expect(subagentResourceSnapshot(store).skills.some(({ id }) => id === health.id)).toBe(false);
  });

  it('returns no MCP servers and the default enabled catalog before any configuration', () => {
    const snapshot = subagentResourceSnapshot(store);
    expect(snapshot.mcpServers).toEqual([]);
    expect(snapshot.skills.map((skill) => skill.id).sort()).toEqual(['change-safety', 'delegation-playbook', 'docker-troubleshooting', 'evidence-driven-debugging',
      'host-health-check', 'incident-discipline', 'network-https-diagnosis', 'server-security-review', 'service-deployment', 'tool-combination']);
  });
});
