import { parseMcpHttpUrl } from '@cloudhelm/core';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';

/** Declarative MCP configuration parsing (W3): URL/CLI text plus JSON in the
 * shared `mcpServers` shape — wrapped (`{"mcpServers": {...}}`), snake_cased
 * or a bare server mapping. Aliases normalize: `type: "local"` (command
 * string or `[exe, ...args]` array) and `"stdio"` become stdio drafts,
 * `"remote"`/`"http"`/`"streamable-http"` become http drafts, a missing type
 * is inferred from `command`/`url`. OpenCode / DevEco `opencode.json` /
 * `deveco.json` files convert as well: legacy direct `mcp` entries and the
 * nested `mcp.servers` map, with `environment` normalized onto `env`,
 * `disabled` inverted onto `enabled`, and tuning-only fields (`timeout`,
 * `codemode`, `protocol`, `pool`) validated then dropped; OAuth-enabled
 * servers are rejected instead of silently de-authenticated, and bare
 * enable/disable markers of inherited servers are skipped. CLI-looking
 * content is matched as data, never executed; env and header values stay
 * literal (`${VAR}`, `{env:VAR}` are never expanded) and ride the draft only
 * until the settings authority stores them encrypted. */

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
const STDIO_FIELDS = ['type', 'command', 'args', 'env', 'cwd', 'enabled', 'disabled', 'description',
  'timeout', 'codemode', 'protocol', 'pool'];
const HTTP_FIELDS = ['type', 'url', 'headers', 'enabled', 'disabled', 'description',
  'oauth', 'timeout', 'codemode', 'protocol', 'pool'];
const HTTP_TYPES = ['http', 'streamable-http', 'remote'];
const OPENCODE_PROTOCOLS = ['legacy', 'auto', '2026-07-28'];
const OPENCODE_TIMEOUT_PHASES = ['startup', 'catalog', 'execution'];

function label(name: unknown): string {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text || text.length > LABEL_MAX || CONTROL_CHARS.test(text)) throw new Error('MCP 名称无效');
  return text;
}

function stringMap(value: unknown, issue: string): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(issue);
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    if (typeof entry !== 'string') throw new Error(issue);
    return [key, entry];
  }));
}

function positiveMillis(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** OpenCode tuning fields carry no connector equivalent, so only their schema
 * shape is validated and the values are dropped: `timeout` as a single
 * positive millisecond number or the per-phase `{startup, catalog,
 * execution}` object; boolean `codemode` / `pool`; enum `protocol`. The
 * connector keeps its own defaults for all of them. */
function dropOpenCodeTuning(fields: Record<string, unknown>): void {
  const timeout = fields.timeout;
  if (timeout !== undefined) {
    const valid = positiveMillis(timeout)
      || (!!timeout && typeof timeout === 'object' && !Array.isArray(timeout)
        && Object.entries(timeout).every(([phase, value]) => OPENCODE_TIMEOUT_PHASES.includes(phase) && positiveMillis(value)));
    if (!valid) throw new Error('MCP 配置无效');
  }
  for (const flag of ['codemode', 'pool']) {
    if (fields[flag] !== undefined && typeof fields[flag] !== 'boolean') throw new Error('MCP 配置无效');
  }
  const protocol = fields.protocol;
  if (protocol !== undefined && (typeof protocol !== 'string' || !OPENCODE_PROTOCOLS.includes(protocol))) {
    throw new Error('MCP 配置无效');
  }
}

function enabledOf(fields: Record<string, unknown>): boolean {
  if (fields.enabled !== undefined && fields.disabled !== undefined) {
    throw new Error('MCP 配置不能同时使用 enabled 与 disabled');
  }
  if (fields.disabled !== undefined) {
    if (typeof fields.disabled !== 'boolean') throw new Error('MCP 配置无效');
    return !fields.disabled;
  }
  if (fields.enabled === undefined) return true;
  if (typeof fields.enabled !== 'boolean') throw new Error('MCP 配置无效');
  return fields.enabled;
}

function stdioDraft(name: string, fields: Record<string, unknown>): McpStdioImportDraft {
  if (Object.keys(fields).some((key) => !STDIO_FIELDS.includes(key))) throw new Error('MCP 配置含不支持的字段');
  dropOpenCodeTuning(fields);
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
  const oauth = fields.oauth;
  if (oauth !== undefined && oauth !== false) {
    if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)) throw new Error('MCP 配置无效');
    throw new Error(`「${name}」使用 OAuth 认证，暂不支持导入`);
  }
  dropOpenCodeTuning(fields);
  if (typeof fields.url !== 'string' || !fields.url.trim()) throw new Error('MCP 配置无效');
  const url = parseMcpHttpUrl(fields.url.trim());
  const draft: McpHttpImportDraft = { label: name, kind: 'http', url: url.href, enabled: enabledOf(fields) };
  if (fields.headers !== undefined) draft.headers = stringMap(fields.headers, 'MCP 配置无效');
  return draft;
}

function entryDraft(rawName: string, fields: Record<string, unknown>): McpImportDraft {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('MCP 配置无效');
  const name = label(rawName);
  if (fields.environment !== undefined) {
    if (fields.env !== undefined) throw new Error('MCP 配置不能同时使用 env 与 environment');
    const { environment, ...rest } = fields;
    fields = { ...rest, env: environment };
  }
  if (fields.httpUrl !== undefined && fields.url === undefined) {
    const { httpUrl, ...rest } = fields;
    fields = { ...rest, url: httpUrl };
  }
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

function decodeDocument(input: string): Record<string, unknown> {
  let decoded: unknown;
  if (/^(?:\{|\/[*\/])/u.test(input)) {
    const issues: ParseError[] = [];
    decoded = parseJsonc(input, issues, { allowTrailingComma: true });
    if (issues.length) throw new Error('JSON / JSONC 格式无效');
  } else if (/^(?:#.*\n\s*)*\[/u.test(input)) {
    try { decoded = parseToml(input); } catch { throw new Error('TOML 格式无效'); }
  } else if (/^[\w"'#-][\s\S]*:/u.test(input)) {
    try { decoded = parseYaml(input, { schema: 'core', maxAliasCount: 0 }); }
    catch { throw new Error('YAML 格式无效或含不支持的别名'); }
  } else throw new Error('支持服务器地址、添加命令或 mcpServers JSON / JSONC、YAML、TOML');
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('MCP 配置必须是对象');
  return decoded as Record<string, unknown>;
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
  const doc = decodeDocument(input);
  const wrapped = doc.mcpServers ?? doc.mcp_servers ?? doc.servers ?? doc.mcp;
  let servers: Record<string, unknown> | undefined;
  if (wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped)) {
    servers = wrapped as Record<string, unknown>;
    // OpenCode's current shape nests the map under `servers` next to a
    // scope-level `timeout`; unwrap it only when it looks like a server map,
    // so a legacy server literally named "servers" still resolves directly.
    const nested = servers.servers;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)
      && Object.values(nested).every((value) => !!value && typeof value === 'object' && !Array.isArray(value))) {
      servers = nested as Record<string, unknown>;
    }
  } else if (wrapped === undefined && Object.values(doc).length > 0
    && Object.values(doc).every((value) => !!value && typeof value === 'object' && !Array.isArray(value))) {
    servers = doc; // bare server mapping, e.g. {"playwright": {"type": "local", "command": [...]}}
  }
  if (!servers) throw new Error('配置需包含 mcpServers、mcp_servers、servers、mcp 对象或裸服务器映射');
  // OpenCode's bare `{enabled: false}` / `{disabled: ...}` entries only toggle
  // servers inherited from a parent config; the pasted file holds nothing to
  // import for them, so they are skipped rather than parsed as servers.
  const entries = Object.entries(servers).filter(([, fields]) => {
    const keys = fields && typeof fields === 'object' && !Array.isArray(fields) ? Object.keys(fields) : [];
    return !(keys.length > 0 && keys.every((key) => key === 'enabled' || key === 'disabled'));
  });
  if (!entries.length || entries.length > MAX_ENTRIES) throw new Error('一次可预览 1–12 个服务器');
  return entries.map(([name, fields]) => entryDraft(name, fields as Record<string, unknown>));
}
