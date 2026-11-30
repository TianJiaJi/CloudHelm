import { parseMcpHttpUrl } from '@cloudhelm/core';

/** Declarative MCP configuration parsing (W3): URL/CLI text plus JSON in the
 * shared `mcpServers` shape — wrapped (`{"mcpServers": {...}}`), snake_cased
 * or a bare server mapping. Aliases normalize: `type: "local"` (command
 * string or `[exe, ...args]` array) and `"stdio"` become stdio drafts,
 * `"remote"`/`"http"`/`"streamable-http"` become http drafts, a missing type
 * is inferred from `command`/`url`. CLI-looking content is matched as data,
 * never executed; env and header values stay literal (`${VAR}` is never
 * expanded) and ride the draft only until the settings authority stores them
 * encrypted. */

export interface McpStdioImportDraft {
  label: string;
  kind: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled?: boolean;
}

export interface McpHttpImportDraft {
  label: string;
  kind: 'http';
  url: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export type McpImportDraft = McpStdioImportDraft | McpHttpImportDraft;

const MAX_TEXT = 24_000;
const MAX_ENTRIES = 12;
const LABEL_MAX = 64;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const STDIO_FIELDS = ['type', 'command', 'args', 'env', 'cwd', 'enabled', 'description'];
const HTTP_FIELDS = ['type', 'url', 'headers', 'enabled', 'description'];
const HTTP_TYPES = ['http', 'streamable-http', 'remote'];

function label(name: unknown): string {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text || text.length > LABEL_MAX || CONTROL_CHARS.test(text)) throw new Error('MCP 名称无效');
  return text;
}

function stringMap(value: unknown, issue: string): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(issue);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') throw new Error(issue);
    result[key] = entry;
  }
  if (!Object.keys(result).length) throw new Error(issue);
  return result;
}

function enabledOf(fields: Record<string, unknown>): boolean {
  if (fields.enabled === undefined) return true;
  if (typeof fields.enabled !== 'boolean') throw new Error('MCP 配置无效');
  return fields.enabled;
}

function stdioDraft(name: string, fields: Record<string, unknown>): McpStdioImportDraft {
  if (Object.keys(fields).some((key) => !STDIO_FIELDS.includes(key))) throw new Error('MCP 配置含不支持的字段');
  const baseArgs: string[] = [];
  let command: string;
  if (Array.isArray(fields.command)) {
    if (!fields.command.length || fields.command.some((part) => typeof part !== 'string' || !part.length)) throw new Error('MCP 配置无效');
    command = fields.command[0]!;
    baseArgs.push(...(fields.command.slice(1) as string[]));
  } else if (typeof fields.command === 'string' && fields.command.trim()) {
    command = fields.command.trim();
  } else throw new Error('MCP 配置无效');
  if (fields.args !== undefined) {
    if (!Array.isArray(fields.args) || fields.args.some((part) => typeof part !== 'string')) throw new Error('MCP 配置无效');
    baseArgs.push(...(fields.args as string[]));
  }
  const draft: McpStdioImportDraft = { label: name, kind: 'stdio', command, enabled: enabledOf(fields) };
  if (baseArgs.length) draft.args = baseArgs;
  if (fields.env !== undefined) draft.env = stringMap(fields.env, 'MCP 配置无效');
  if (fields.cwd !== undefined) {
    if (typeof fields.cwd !== 'string' || !fields.cwd.trim()) throw new Error('MCP 配置无效');
    draft.cwd = fields.cwd.trim();
  }
  return draft;
}

function httpDraft(name: string, fields: Record<string, unknown>): McpHttpImportDraft {
  if (Object.keys(fields).some((key) => !HTTP_FIELDS.includes(key))) throw new Error('MCP 配置含不支持的字段');
  if (typeof fields.url !== 'string' || !fields.url.trim()) throw new Error('MCP 配置无效');
  const url = parseMcpHttpUrl(fields.url.trim());
  const draft: McpHttpImportDraft = { label: name, kind: 'http', url: url.href, enabled: enabledOf(fields) };
  if (fields.headers !== undefined) draft.headers = stringMap(fields.headers, 'MCP 配置无效');
  return draft;
}

function entryDraft(rawName: string, fields: Record<string, unknown>): McpImportDraft {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('MCP 配置无效');
  const name = label(rawName);
  const type = fields.type;
  if (type === 'local' || type === 'stdio') return stdioDraft(name, fields);
  if (type === undefined) {
    if (fields.command !== undefined) return stdioDraft(name, fields);
    if (fields.url !== undefined) return httpDraft(name, fields);
    throw new Error('MCP 配置无效');
  }
  if (typeof type !== 'string' || !HTTP_TYPES.includes(type)) throw new Error(`不支持的 MCP 服务器类型：${String(type)}`);
  return httpDraft(name, fields);
}

/** Parse declarative forms only. */
export function parseMcpConfig(text: unknown): McpImportDraft[] {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw new Error('请输入不超过 24 KB 的 MCP 配置');
  const input = text.trim();
  if (/^https?:\/\/\S+$/u.test(input)) {
    const url = parseMcpHttpUrl(input);
    return [{ label: url.host.slice(0, LABEL_MAX), kind: 'http', url: url.href }];
  }
  const cli = /^(?:pi|codex) mcp add ([\w.-]{1,64}) --url (\S+)$/u.exec(input)
    ?? /^(?:claude|gemini) mcp add --transport http ([\w.-]{1,64}) (\S+)$/u.exec(input);
  if (cli) {
    const url = parseMcpHttpUrl(cli[2]!);
    return [{ label: cli[1]!, kind: 'http', url: url.href }];
  }
  if (!input.startsWith('{')) throw new Error('支持服务器地址、添加命令或 mcpServers JSON（含 local/remote 格式）');
  let decoded: unknown;
  try { decoded = JSON.parse(input); } catch { throw new Error('JSON 格式无效；请移除示例注释'); }
  const doc = decoded as Record<string, unknown>;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('JSON 格式无效；请移除示例注释');
  const wrapped = doc.mcpServers ?? doc.mcp_servers;
  let servers: Record<string, unknown> | undefined;
  if (wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped)) servers = wrapped as Record<string, unknown>;
  else if (doc.mcpServers === undefined && doc.mcp_servers === undefined && Object.values(doc).length > 0
    && Object.values(doc).every((value) => !!value && typeof value === 'object' && !Array.isArray(value))) {
    servers = doc; // bare server mapping, e.g. {"playwright": {"type": "local", "command": [...]}}
  }
  if (!servers) throw new Error('JSON 需包含 mcpServers/mcp_servers 对象或裸服务器映射');
  const entries = Object.entries(servers);
  if (!entries.length || entries.length > MAX_ENTRIES) throw new Error('一次可预览 1–12 个服务器');
  return entries.map(([name, fields]) => entryDraft(name, fields as Record<string, unknown>));
}
