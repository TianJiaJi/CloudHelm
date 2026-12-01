import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SubagentMcpServer, SubagentSkillDocument } from '@cloudhelm/core';
import { createMcpExtension, type ExtensionFactory, type McpServerEntry, type McpTransportFactory } from '@earendil-works/pi-coding-agent';
import { StdioTransport, StreamableHttpTransport } from '@earendil-works/pi-mcp';
import { approvedMcpTransport } from './pi-mcp-approved-transport.js';

/** v1.5 P8 subagent resource assembly: enabled MCP settings servers join the
 * session through the pi MCP extension, published skills are materialized as
 * Agent Skills files inside the workspace. W3: servers are a stdio/http
 * union — npx/uvx style commands spawn through StdioTransport (cross-spawn
 * resolves .cmd shims on Windows), http servers keep the headerless-unless-
 * configured streamable transport with no reconnection, no OAuth hand-off. */

/** Direct exposure declares server tools to the model right away; the first
 * turn waits at most this long for still-connecting servers. */
export const SUBAGENT_MCP_STARTUP_WAIT_MS = 5000;
export const SUBAGENT_SKILL_FILE = 'SKILL.md';
const MCP_SOURCE = 'cloudhelm-settings';

/** Extension entries named by the settings connector id (UUID, valid MCP
 * server-name charset); the human label only becomes the description, never a
 * tool namespace. Env and header values ride the snapshot in main/utility
 * process memory only. */
export function subagentMcpEntries(servers: readonly SubagentMcpServer[]): McpServerEntry[] {
  return servers.map((server): McpServerEntry => {
    if (server.kind === 'stdio') {
      const config: McpServerEntry['config'] = { type: 'stdio', command: server.command, exposure: 'direct', description: server.label };
      if (server.args?.length) config.args = [...server.args];
      if (server.env) config.env = { ...server.env };
      if (server.cwd) config.cwd = server.cwd;
      return { name: server.id, config, source: MCP_SOURCE };
    }
    const config: McpServerEntry['config'] = { type: 'http', url: server.url, exposure: 'direct', description: server.label };
    if (server.headers) config.headers = { ...server.headers };
    return { name: server.id, config, source: MCP_SOURCE };
  });
}

/** Transport dispatch: stdio spawns the configured command (stderr piped so
 * server chatter never reaches the terminal), http keeps the streamable
 * transport with no SSE-stream reconnection — a dropped stream stays dropped
 * and the next call reconnects lazily. No OAuth or auth provider in either
 * path — the credential audit pins both. */
export const subagentMcpTransportFactory: McpTransportFactory = (entry) => {
  const config = entry.config;
  if ('url' in config) return new StreamableHttpTransport({ url: config.url, ...(config.headers ? { headers: config.headers } : {}),
    reconnect: { maxRetries: 0 } });
  if ('command' in config) {
    return new StdioTransport({ command: config.command, ...(config.args ? { args: config.args } : {}),
      ...(config.env ? { env: config.env } : {}), ...(config.cwd ? { cwd: config.cwd } : {}), stderr: 'pipe' });
  }
  throw new Error('子代理 MCP 传输类型无效');
};

/** The pi MCP extension bound to the enabled settings servers; undefined when
 * there is nothing to connect, so sessions without servers stay bare. */
export function subagentMcpExtension(servers: readonly SubagentMcpServer[]): ExtensionFactory | undefined {
  if (!servers.length) return undefined;
  return createMcpExtension({
    loadConfig: () => ({ servers: subagentMcpEntries(servers), errors: [], autoEnableCodemode: false }),
    createTransport: (entry, cwd, auth) => {
      const transport = subagentMcpTransportFactory(entry, cwd, auth);
      return approvedMcpTransport(transport, servers.find(({ id }) => id === entry.name)?.toolApprovals ?? []);
    },
    startupWaitMs: SUBAGENT_MCP_STARTUP_WAIT_MS
  });
}

/** Materialize published skills as Agent Skills files under
 * `<workspace>/skills/<id>/SKILL.md` plus their reviewed attachments at their
 * relative paths, matching the Agent Skills directory layout so market skills
 * keep working. Returns the skills directory for the resource loader, or
 * undefined when there is nothing to materialize. Attachment paths arrive
 * validated (relative, no `..`, no backslash), so the join stays inside the
 * skill directory. */
export async function materializeSubagentSkills(workspaceDirectory: string,
  skills: readonly SubagentSkillDocument[]): Promise<string | undefined> {
  if (!skills.length) return undefined;
  const directory = join(workspaceDirectory, 'skills');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const skill of skills) {
    const skillDirectory = join(directory, skill.id);
    await mkdir(skillDirectory, { recursive: true, mode: 0o700 });
    await writeFile(join(skillDirectory, SUBAGENT_SKILL_FILE), skillDocument(skill), { mode: 0o600 });
    for (const file of skill.files ?? []) {
      const target = join(skillDirectory, file.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, file.content, { mode: 0o600 });
    }
  }
  return directory;
}

function skillDocument(skill: SubagentSkillDocument): string {
  return `---\nname: ${skill.id}\ndescription: ${JSON.stringify(skill.description)}\n${skill.userInvocable === false ? 'user-invocable: false\n' : ''}---\n${skill.body}\n`;
}
