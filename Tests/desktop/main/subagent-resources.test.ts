import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '@cloudhelm/adapters';
import { subagentResourceSnapshot } from '../../../apps/desktop/src/main/subagent-resources.js';
import { McpSettingsAuthority } from '../../../apps/desktop/src/main/mcp-settings.js';
import { writePersonalSkill } from '../../../apps/desktop/src/main/skill-drafts.js';
import { listSkills, setSkillEnabled } from '../../../apps/desktop/src/main/skill-settings.js';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
let store: SqliteStore;
beforeEach(() => { store = new SqliteStore(':memory:'); });
afterEach(() => store.close());

describe('subagent resource snapshot', () => {
  it('includes only enabled MCP connectors, reduced to id, label and the kind-bound target', async () => {
    const authority = new McpSettingsAuthority(store, async () => []);
    const [docs] = await authority.update({ kind: 'add', draft: { label: 'Docs', kind: 'http', url: 'https://docs.example.com/mcp' } });
    await authority.update({ kind: 'add', draft: { label: 'Hidden', kind: 'http', url: 'https://hidden.example.com/mcp' } });
    await authority.update({ kind: 'add', draft: { label: 'Runner', kind: 'stdio', command: 'npx', args: ['-y', 'docs-mcp'] } });
    await authority.update({ kind: 'enabled', id: docs!.id, enabled: true });
    const snapshot = subagentResourceSnapshot(store);
    expect(snapshot.mcpServers).toEqual([{ id: docs!.id, label: 'Docs', kind: 'http', url: 'https://docs.example.com/mcp' }]);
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

  it('returns no MCP servers and the default enabled catalog before any configuration', () => {
    const snapshot = subagentResourceSnapshot(store);
    expect(snapshot.mcpServers).toEqual([]);
    expect(snapshot.skills.map((skill) => skill.id).sort()).toEqual(['change-safety', 'delegation-playbook', 'incident-discipline', 'tool-combination']);
  });
});
