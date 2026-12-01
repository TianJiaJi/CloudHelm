/** Subagent resource snapshot (v1.5 P8): the enabled MCP servers and the
 * published, enabled CloudHelm skills a subagent session automatically
 * receives. Main builds the snapshot from its settings store and pushes it to
 * the worker; the worker re-validates here before any session assembly. The
 * contracts layer carries a structurally identical projection; this module is
 * the validation authority. Skill documents reuse the knowledge-draft rules
 * (single-line description, 32 KB Markdown body, credential redaction).
 *
 * W3: MCP servers are a stdio/http union supporting npx-style local commands
 * and loopback/HTTPS endpoints; env and header values ride the snapshot in
 * main/utility process memory only, never renderer views. */

import { validateKnowledgeDraft, type KnowledgeDraft } from './skill-draft.js';

interface McpToolApproval { name: string; digest: string }

export interface SubagentMcpStdioServer {
  toolApprovals?: McpToolApproval[];
  id: string;
  label: string;
  kind: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface SubagentMcpHttpServer {
  toolApprovals?: McpToolApproval[];
  id: string;
  label: string;
  kind: 'http';
  url: string;
  headers?: Record<string, string>;
}

export type SubagentMcpServer = SubagentMcpStdioServer | SubagentMcpHttpServer;

export type SubagentSkillDocument = KnowledgeDraft;

export interface SubagentResourceSnapshot {
  mcpServers: SubagentMcpServer[];
  skills: SubagentSkillDocument[];
}

/** Mirrors the MCP settings connector cap. */
export const SUBAGENT_MCP_SERVERS_MAX = 12;
/** Bundled catalog plus the published personal-skill library cap. */
export const SUBAGENT_SKILLS_MAX = 64;
export const SUBAGENT_MCP_LABEL_MAX = 64;
export const SUBAGENT_MCP_COMMAND_MAX = 512;
export const SUBAGENT_MCP_ARGS_MAX = 64;
export const SUBAGENT_MCP_ARG_MAX = 1024;
export const SUBAGENT_MCP_ENV_MAX = 32;
export const SUBAGENT_MCP_NAME_MAX = 128;
export const SUBAGENT_MCP_VALUE_MAX = 4096;
export const SUBAGENT_MCP_CWD_MAX = 1024;
export const SUBAGENT_MCP_URL_MAX = 2048;
export const SUBAGENT_MCP_HEADERS_MAX = 32;
const MCP_ID_PATTERN = /^[0-9a-f-]{36}$/u;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/u;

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

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(hostname);
  return !!octets && octets.slice(1).every((octet) => Number(octet) <= 255) && octets[1] === '127';
}

/** Endpoint policy: plain http only on loopback hosts, https anywhere else,
 * never credentials, query strings or fragments. Ports stay allowed. */
export function parseMcpHttpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('MCP 服务器地址无效');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname) {
    throw new Error('MCP 服务器地址必须是 HTTPS 或回环 HTTP');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('MCP 服务器地址不得包含凭据、查询或片段');
  }
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) {
    throw new Error('HTTP MCP 服务器仅允许回环地址');
  }
  return url;
}

function label(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > SUBAGENT_MCP_LABEL_MAX
    || CONTROL_CHARS.test(value)) throw new Error('MCP 服务器名称无效');
  return value;
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > SUBAGENT_MCP_NAME_MAX
    || CONTROL_CHARS.test(value) || value.includes('=')) throw new Error('MCP 环境变量名无效');
  return value;
}

function valueString(value: unknown, issue: string, max = SUBAGENT_MCP_VALUE_MAX): string {
  if (typeof value !== 'string' || !value.length || value.length > max
    || value.includes('\u0000')) throw new Error(issue);
  return value;
}

function headerValue(value: unknown): string {
  const text = valueString(value, 'MCP 自定义请求头无效');
  if (CONTROL_CHARS.test(text)) throw new Error('MCP 自定义请求头无效');
  return text;
}

/** Validates one env/headers record: bounded size, sane names, literal values. */
function recordMap(value: unknown, nameRule: (name: unknown) => string, valueRule: (value: unknown) => string,
  cap: number, issue: string): Record<string, string> {
  const source = object(value, issue);
  const entries = Object.entries(source);
  if (!entries.length || entries.length > cap) throw new Error(issue);
  const result: Record<string, string> = {};
  for (const [key, entry] of entries) result[nameRule(key)] = valueRule(entry);
  return result;
}

/** Single-server validation shared by the settings authority (add path) and
 * the snapshot re-validation below. Throws plain errors with field-specific
 * messages; the snapshot wrapper converts them to SubagentResourcesError. */
export function validateSubagentMcpServer(value: unknown): SubagentMcpServer {
  const server = value as Record<string, unknown>;
  if (!server || typeof server !== 'object' || Array.isArray(server)) throw new Error('MCP 服务器必须是对象');
  if (typeof server.id !== 'string' || !MCP_ID_PATTERN.test(server.id)) throw new Error('MCP 服务器 id 无效');
  const name = label(server.label);
  const toolApprovals = validateToolApprovals(server.toolApprovals);
  const approval = toolApprovals ? { toolApprovals } : {};
  if (server.kind === 'stdio') {
    exactFields(server, ['id', 'label', 'kind', 'command', 'args', 'env', 'cwd', 'toolApprovals'], 'MCP 服务器');
    const command = valueString(server.command, 'MCP command 无效', SUBAGENT_MCP_COMMAND_MAX);
    if (CONTROL_CHARS.test(command)) throw new Error('MCP command 无效');
    const result: SubagentMcpStdioServer = { id: server.id, label: name, kind: 'stdio', command, ...approval };
    if (server.args !== undefined) {
      if (!Array.isArray(server.args) || !server.args.length || server.args.length > SUBAGENT_MCP_ARGS_MAX
        || server.args.some((arg) => typeof arg !== 'string' || !arg.length || arg.length > SUBAGENT_MCP_ARG_MAX
          || CONTROL_CHARS.test(arg))) throw new Error('MCP args 无效');
      result.args = [...server.args as string[]];
    }
    if (server.env !== undefined) {
      result.env = recordMap(server.env, identifier, (value) => valueString(value, 'MCP 环境变量无效'), SUBAGENT_MCP_ENV_MAX, 'MCP 环境变量无效');
    }
    if (server.cwd !== undefined) {
      const cwd = valueString(server.cwd, 'MCP 工作目录无效', SUBAGENT_MCP_CWD_MAX);
      if (CONTROL_CHARS.test(cwd)) throw new Error('MCP 工作目录无效');
      result.cwd = cwd;
    }
    return result;
  }
  if (server.kind === 'http') {
    exactFields(server, ['id', 'label', 'kind', 'url', 'headers', 'toolApprovals'], 'MCP 服务器');
    const rawUrl = server.url;
    if (typeof rawUrl !== 'string' || !rawUrl.length || rawUrl.length > SUBAGENT_MCP_URL_MAX
      || CONTROL_CHARS.test(rawUrl)) throw new Error('MCP 服务器地址无效');
    const url = parseMcpHttpUrl(rawUrl);
    const result: SubagentMcpHttpServer = { id: server.id, label: name, kind: 'http', url: url.href, ...approval };
    if (server.headers !== undefined) {
      const headers = recordMap(server.headers, (name) => {
        if (typeof name !== 'string' || !HEADER_NAME.test(name)) throw new Error('MCP 自定义请求头无效');
        return name;
      }, headerValue, SUBAGENT_MCP_HEADERS_MAX, 'MCP 自定义请求头无效');
      result.headers = headers;
    }
    return result;
  }
  throw new Error('MCP 服务器类型无效');
}

function validateToolApprovals(value: unknown): McpToolApproval[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) fail('MCP 工具批准列表无效');
  const names = new Set<string>();
  return value.map((entry) => {
    const { name, digest } = object(entry, 'MCP 工具批准');
    if (typeof name !== 'string' || !/^[\w.-]{1,128}$/u.test(name) || names.has(name)
      || typeof digest !== 'string' || !/^[\da-f]{64}$/u.test(digest)) fail('MCP 工具批准无效');
    names.add(name);
    return { name, digest };
  });
}

function assertMcpServer(value: unknown): SubagentMcpServer {
  try {
    return validateSubagentMcpServer(value);
  } catch (error) {
    fail(error instanceof Error ? error.message : 'MCP 服务器无效');
  }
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
    exactFields(document, ['id', 'description', 'body', 'files', 'userInvocable', 'disableModelInvocation'], '技能文档');
    const validated = validateKnowledgeDraft(document);
    if (seenSkill.has(validated.id)) fail('技能 id 重复');
    seenSkill.add(validated.id);
    return validated;
  });
  return { mcpServers: validatedServers, skills: validatedSkills };
}
