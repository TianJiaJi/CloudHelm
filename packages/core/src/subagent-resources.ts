/** Subagent resource snapshot (v1.5 P8): the enabled MCP servers and the
 * published, enabled CloudHelm skills a subagent session automatically
 * receives. Main builds the snapshot from its settings store and pushes it to
 * the worker; the worker re-validates here before any session assembly. The
 * contracts layer carries a structurally identical projection; this module is
 * the validation authority. Skill documents reuse the knowledge-draft rules
 * (single-line description, 8 KB Markdown body, credential redaction). */

import { validateKnowledgeDraft, type KnowledgeDraft } from './skill-draft.js';

export interface SubagentMcpServer {
  id: string;
  label: string;
  endpoint: string;
}

export type SubagentSkillDocument = KnowledgeDraft;

export interface SubagentResourceSnapshot {
  mcpServers: SubagentMcpServer[];
  skills: SubagentSkillDocument[];
}

/** Mirrors the MCP settings connector cap. */
export const SUBAGENT_MCP_SERVERS_MAX = 12;
/** Bundled catalog plus the published personal-skill library cap. */
export const SUBAGENT_SKILLS_MAX = 50;
export const SUBAGENT_MCP_LABEL_MAX = 64;
export const SUBAGENT_MCP_ENDPOINT_MAX = 2048;
const MCP_ID_PATTERN = /^[0-9a-f-]{36}$/u;

export class SubagentResourcesError extends Error {
  constructor(readonly issue: string) {
    super(`子代理资源快照无效：${issue}`);
    this.name = 'SubagentResourcesError';
  }
}

function fail(issue: string): never {
  throw new SubagentResourcesError(issue);
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${field} 必须是对象`);
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, fields: string[], label: string): void {
  if (Object.keys(value).some((key) => !fields.includes(key))) fail(`${label} 含未知字段`);
}

function assertMcpServer(value: unknown): SubagentMcpServer {
  const server = object(value, 'MCP 服务器');
  exactFields(server, ['id', 'label', 'endpoint'], 'MCP 服务器');
  if (typeof server.id !== 'string' || !MCP_ID_PATTERN.test(server.id)) fail('MCP 服务器 id 无效');
  if (typeof server.label !== 'string' || !server.label.length || server.label.length > SUBAGENT_MCP_LABEL_MAX
    || /[\u0000-\u001f\u007f]/u.test(server.label)) fail('MCP 服务器名称无效');
  const endpoint = server.endpoint;
  if (typeof endpoint !== 'string' || !endpoint.length || endpoint.length > SUBAGENT_MCP_ENDPOINT_MAX
    || /[\u0000-\u0020\u007f]/u.test(endpoint)) fail('MCP 服务器地址无效');
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return fail('MCP 服务器地址无效');
  }
  // Public HTTPS endpoints only: no embedded credentials, no private schemes.
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) fail('MCP 服务器地址必须是公网 HTTPS');
  return { id: server.id, label: server.label, endpoint };
}

/** Pure structural validation; unknown fields are rejected so the snapshot
 * stays closed-world and later assembly never meets undocumented data. */
export function validateSubagentResources(value: unknown): SubagentResourceSnapshot {
  const snapshot = object(value, '资源快照');
  exactFields(snapshot, ['mcpServers', 'skills'], '资源快照');
  const mcpServers = snapshot.mcpServers;
  if (!Array.isArray(mcpServers) || mcpServers.length > SUBAGENT_MCP_SERVERS_MAX) {
    fail(`mcpServers 必须是最多 ${SUBAGENT_MCP_SERVERS_MAX} 项的数组`);
  }
  const skills = snapshot.skills;
  if (!Array.isArray(skills) || skills.length > SUBAGENT_SKILLS_MAX) {
    fail(`skills 必须是最多 ${SUBAGENT_SKILLS_MAX} 项的数组`);
  }
  const seenMcp = new Set<string>();
  const validatedServers = mcpServers.map((server) => {
    const validated = assertMcpServer(server);
    if (seenMcp.has(validated.id)) fail('MCP 服务器 id 重复');
    seenMcp.add(validated.id);
    return validated;
  });
  const seenSkill = new Set<string>();
  const validatedSkills = skills.map((skill) => {
    const document = object(skill, '技能文档');
    exactFields(document, ['id', 'description', 'body'], '技能文档');
    const validated = validateKnowledgeDraft(document);
    if (seenSkill.has(validated.id)) fail('技能 id 重复');
    seenSkill.add(validated.id);
    return validated;
  });
  return { mcpServers: validatedServers, skills: validatedSkills };
}
