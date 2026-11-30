import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StreamableHttpTransport } from '@earendil-works/pi-mcp';
import type { SubagentMcpServer, SubagentSkillDocument } from '@cloudhelm/core';
import { materializeSubagentSkills, SUBAGENT_MCP_STARTUP_WAIT_MS, SUBAGENT_SKILL_FILE,
  subagentMcpEntries, subagentMcpExtension, subagentMcpTransportFactory } from '../../packages/adapters/src/pi-subagent-resources.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const SERVER: SubagentMcpServer = { id: '01234567-89ab-cdef-0123-456789abcdef', label: 'Docs', endpoint: 'https://docs.example.com/mcp' };
const SKILL: SubagentSkillDocument = { id: 'deploy-checks', description: '部署前检查清单', body: '逐项核对回滚与备份。' };
/** Credential markers that must never appear in any settings-derived assembly. */
const CREDENTIAL_MARKERS = ['Authorization', 'Bearer', 'token', 'apiKey', 'oauth', 'password'];

describe('subagent MCP settings assembly', () => {
  it('builds entries from id, label and endpoint only — no credential channel exists (audit)', () => {
    const [entry] = subagentMcpEntries([SERVER]);
    expect(entry).toBeDefined();
    expect(entry!.name).toBe(SERVER.id); // UUID stays a valid server name
    expect(entry!.source).toBe('cloudhelm-settings');
    expect(Object.keys(entry!.config).sort()).toEqual(['description', 'exposure', 'type', 'url']);
    expect(entry!.config).toMatchObject({ type: 'http', url: SERVER.endpoint, exposure: 'direct', description: SERVER.label });
    const serialized = JSON.stringify(entry);
    for (const marker of CREDENTIAL_MARKERS) expect(serialized.toLowerCase()).not.toContain(marker.toLowerCase());
  });

  it('creates a headerless streamable HTTP transport without SSE reconnection (audit)', () => {
    const [entry] = subagentMcpEntries([SERVER]);
    const transport = subagentMcpTransportFactory(entry!, process.cwd(), undefined);
    expect(transport).toBeInstanceOf(StreamableHttpTransport);
    const http = transport as StreamableHttpTransport;
    expect(http.url.href).toBe(SERVER.endpoint);
    expect(http.options.reconnect).toEqual({ maxRetries: 0 }); // a dropped stream stays dropped
    expect(http.options.headers).toBeUndefined(); // no Authorization or session header injection
    expect(http.options.authProvider).toBeUndefined(); // no OAuth hand-off
    expect(http.options.fetch).toBeUndefined();
  });

  it('rejects non-HTTP servers outright', () => {
    const stdioEntry = { name: 'local', config: { type: 'stdio' as const, command: 'noop' }, source: 'test' };
    expect(() => subagentMcpTransportFactory(stdioEntry, process.cwd(), undefined)).toThrow('仅支持 HTTP');
  });

  it('stays bare without servers and carries the bounded startup wait with codemode off', () => {
    expect(subagentMcpExtension([])).toBeUndefined();
    expect(SUBAGENT_MCP_STARTUP_WAIT_MS).toBe(5000);
    const factory = subagentMcpExtension([SERVER]);
    expect(typeof factory).toBe('function'); // createMcpExtension returns the ExtensionFactory
  });
});

describe('subagent skill materialization', () => {
  it('writes one SKILL.md per skill under <workspace>/skills/<id> with frontmatter and body', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'cloudhelm-skills-'));
    cleanup.push(() => rm(workspace, { recursive: true, force: true }));
    const directory = await materializeSubagentSkills(workspace, [SKILL]);
    expect(directory).toBe(join(workspace, 'skills'));
    expect((await readdir(directory!)).sort()).toEqual([SKILL.id]);
    const text = await readFile(join(directory!, SKILL.id, SUBAGENT_SKILL_FILE), 'utf8');
    expect(text).toBe(`---\nname: ${SKILL.id}\ndescription: ${SKILL.description}\n---\n${SKILL.body}\n`);
    for (const marker of CREDENTIAL_MARKERS) expect(text.toLowerCase()).not.toContain(marker.toLowerCase());
  });

  it('materializes nothing for an empty library', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'cloudhelm-skills-empty-'));
    cleanup.push(() => rm(workspace, { recursive: true, force: true }));
    expect(await materializeSubagentSkills(workspace, [])).toBeUndefined();
    expect(await readdir(workspace)).toEqual([]);
  });
});
