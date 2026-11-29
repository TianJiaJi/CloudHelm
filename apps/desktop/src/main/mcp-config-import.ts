import { validatePublicMcpEndpoint } from '@cloudhelm/adapters';
import type { McpConnectorDraft } from '@cloudhelm/contracts';

function draft(label: string, endpoint: string): McpConnectorDraft {
  if (!label.trim() || label.length > 64 || /[\u0000-\u001f\u007f]/u.test(label)) throw new Error('MCP 名称无效');
  return { label: label.trim(), endpoint: validatePublicMcpEndpoint(endpoint).href };
}

/** Parse declarative forms only. CLI-looking content is matched as data, never executed. */
export function parseMcpConfig(text: unknown): McpConnectorDraft[] {
  if (typeof text !== 'string' || !text.trim() || text.length > 24_000) throw new Error('请输入不超过 24 KB 的 MCP 配置');
  const input = text.trim();
  if (/^https:\/\/\S+$/u.test(input)) {
    const url = validatePublicMcpEndpoint(input);
    return [draft(url.hostname.slice(0, 64), url.href)];
  }
  const cli = /^(?:pi|codex) mcp add ([\w.-]{1,64}) --url (https:\/\/\S+)$/u.exec(input)
    ?? /^(?:claude|gemini) mcp add --transport http ([\w.-]{1,64}) (https:\/\/\S+)$/u.exec(input);
  if (cli) return [draft(cli[1]!, cli[2]!)];
  if (input.startsWith('{')) {
    let decoded: unknown;
    try { decoded = JSON.parse(input); } catch { throw new Error('JSON 格式无效；请移除示例注释'); }
    const doc = decoded as Record<string, unknown>;
    const servers = doc.mcpServers ?? doc.mcp_servers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('JSON 需包含 mcpServers 或 mcp_servers 对象');
    const entries = Object.entries(servers);
    if (!entries.length || entries.length > 12) throw new Error('一次可预览 1–12 个服务器');
    return entries.map(([label, value]) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('服务器配置无效');
      const fields = value as Record<string, unknown>;
      if (typeof fields.url !== 'string' || Object.keys(fields).some((key) => !['url', 'type', 'description'].includes(key))
        || (fields.type !== undefined && fields.type !== 'http' && fields.type !== 'streamable-http'))
        throw new Error('仅支持无凭据的公网 HTTPS 配置；不导入 command、args、env、headers 或认证字段');
      return draft(label, fields.url);
    });
  }
  throw new Error('支持 HTTPS URL、MCP JSON 或带 --url 的 Pi/Codex 添加命令；不会执行 NPX、UVX 或其他命令');
}
