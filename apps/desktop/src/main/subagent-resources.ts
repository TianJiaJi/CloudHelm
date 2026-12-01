import type { SqliteStore } from '@cloudhelm/adapters';
import type { SubagentResourceSnapshot, SubagentSkillDocument } from '@cloudhelm/contracts';
import { McpSettingsAuthority } from './mcp-settings.js';
import { listSkills, readSkill } from './skill-settings.js';
import { invocationFlags } from './skill-drafts.js';

/** Snapshot of the enabled MCP connectors and enabled skills (bundled catalog
 * plus published personal skills) that subagent sessions receive (v1.5 P8).
 * Read-only over the settings store; a skill that changes or disappears
 * mid-read is skipped rather than fatal, so one stale entry cannot block the
 * whole push. MCP env/header values decrypt in the main process and ride the
 * runtime push only; the worker re-validates before any session assembly. */
export function subagentResourceSnapshot(store: SqliteStore): SubagentResourceSnapshot {
  const mcpServers = new McpSettingsAuthority(store).snapshotServers();
  const skills: SubagentSkillDocument[] = [];
  for (const skill of listSkills(store)) {
    if (!skill.enabled) continue;
    try {
      const document = readSkill(store, skill);
      skills.push({ id: document.id, description: document.description, body: document.body, ...invocationFlags(document),
        ...(document.files?.length ? { files: document.files } : {}) });
    } catch { /* 技能在读取间隙变化：跳过本次快照，下次推送补齐 */ }
  }
  return { mcpServers, skills };
}
