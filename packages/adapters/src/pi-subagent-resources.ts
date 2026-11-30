import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SubagentMcpServer, SubagentSkillDocument } from '@cloudhelm/core';
import { createMcpExtension, type ExtensionFactory, type McpServerEntry, type McpTransportFactory } from '@earendil-works/pi-coding-agent';
import { StreamableHttpTransport } from '@earendil-works/pi-mcp';

/** v1.5 P8 subagent resource assembly: enabled MCP settings servers join the
 * session through the pi MCP extension, published skills are materialized as
 * Agent Skills files inside the workspace. Credentials never ride this path:
 * entries are built only from {id,label,endpoint} and the transport carries no
 * headers, OAuth or auth provider (public HTTPS endpoints only). */

/** Direct exposure declares server tools to the model right away; the first
 * turn waits at most this long for still-connecting servers. */
export const SUBAGENT_MCP_STARTUP_WAIT_MS = 5000;
export const SUBAGENT_SKILL_FILE = 'SKILL.md';
const MCP_SOURCE = 'cloudhelm-settings';

/** Extension entries named by the settings connector id (UUID, valid MCP
 * server-name charset); the human label only becomes the description, never a
 * tool namespace. */
export function subagentMcpEntries(servers: readonly SubagentMcpServer[]): McpServerEntry[] {
  return servers.map((server): McpServerEntry => ({
    name: server.id,
    config: { type: 'http', url: server.endpoint, exposure: 'direct', description: server.label },
    source: MCP_SOURCE
  }));
}

/** Streamable HTTP transport with no SSE-stream reconnection: a dropped
 * stream stays dropped and the next call reconnects lazily. No headers, no
 * auth provider — the credential audit pins both. */
export const subagentMcpTransportFactory: McpTransportFactory = (entry) => {
  const config = entry.config;
  if (!('url' in config)) throw new Error('子代理 MCP 传输仅支持 HTTP 服务器');
  return new StreamableHttpTransport({ url: config.url, reconnect: { maxRetries: 0 } });
};

/** The pi MCP extension bound to the enabled settings servers; undefined when
 * there is nothing to connect, so sessions without servers stay bare. */
export function subagentMcpExtension(servers: readonly SubagentMcpServer[]): ExtensionFactory | undefined {
  if (!servers.length) return undefined;
  return createMcpExtension({
    loadConfig: () => ({ servers: subagentMcpEntries(servers), errors: [], autoEnableCodemode: false }),
    createTransport: subagentMcpTransportFactory,
    startupWaitMs: SUBAGENT_MCP_STARTUP_WAIT_MS
  });
}

/** Materialize published skills as Agent Skills files under
 * `<workspace>/skills/<id>/SKILL.md`. Returns the skills directory for the
 * resource loader, or undefined when there is nothing to materialize. */
export async function materializeSubagentSkills(workspaceDirectory: string,
  skills: readonly SubagentSkillDocument[]): Promise<string | undefined> {
  if (!skills.length) return undefined;
  const directory = join(workspaceDirectory, 'skills');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const skill of skills) {
    const skillDirectory = join(directory, skill.id);
    await mkdir(skillDirectory, { recursive: true, mode: 0o700 });
    await writeFile(join(skillDirectory, SUBAGENT_SKILL_FILE), skillDocument(skill), { mode: 0o600 });
  }
  return directory;
}

function skillDocument(skill: SubagentSkillDocument): string {
  return `---\nname: ${skill.id}\ndescription: ${skill.description}\n---\n${skill.body}\n`;
}
