import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StdioTransport, StreamableHttpTransport } from '@earendil-works/pi-mcp';
import type { McpServerEntry } from '@earendil-works/pi-coding-agent';
import type { SubagentMcpHttpServer, SubagentMcpStdioServer, SubagentSkillDocument } from '@cloudhelm/core';
import { materializeSubagentSkills, SUBAGENT_MCP_STARTUP_WAIT_MS, SUBAGENT_SKILL_FILE,
  subagentMcpEntries, subagentMcpExtension, subagentMcpTransportFactory } from '../../packages/adapters/src/pi-subagent-resources.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const HTTP: SubagentMcpHttpServer = { id: '01234567-89ab-cdef-0123-456789abcdef', label: 'Docs', kind: 'http',
  url: 'https://docs.example.com/mcp' };
const HTTP_WITH_HEADERS: SubagentMcpHttpServer = { ...HTTP, headers: { 'X-Api-Key': 'secret-value' } };
const STDIO: SubagentMcpStdioServer = { id: '01234567-89ab-cdef-0123-456789abcdee', label: 'Playwright', kind: 'stdio',
  command: 'npx', args: ['-y', '@playwright/mcp@latest'], env: { CI: '1' }, cwd: 'C:\\tmp' };
const SKILL: SubagentSkillDocument = { id: 'deploy-checks', description: '部署前检查清单', body: '逐项核对回滚与备份。' };
/** Credential markers that must never appear in any settings-derived assembly without encryption. */
const CREDENTIAL_MARKERS = ['Bearer', 'oauth', 'password'];

describe('subagent MCP settings assembly', () => {
  it('builds http entries from id, label and url only — no credential channel exists (audit)', () => {
    const [entry] = subagentMcpEntries([HTTP]);
    expect(entry).toBeDefined();
    expect(entry!.name).toBe(HTTP.id); // UUID stays a valid server name
    expect(entry!.source).toBe('cloudhelm-settings');
    expect(Object.keys(entry!.config).sort()).toEqual(['description', 'exposure', 'type', 'url']);
    expect(entry!.config).toMatchObject({ type: 'http', url: HTTP.url, exposure: 'direct', description: HTTP.label });
    const serialized = JSON.stringify(entry);
    for (const marker of CREDENTIAL_MARKERS) expect(serialized.toLowerCase()).not.toContain(marker.toLowerCase());
  });

  it('builds stdio entries with command, args, env and cwd as declarative fields', () => {
    const [entry] = subagentMcpEntries([STDIO]);
    expect(entry!.name).toBe(STDIO.id);
    expect(Object.keys(entry!.config).sort()).toEqual(['args', 'command', 'cwd', 'description', 'env', 'exposure', 'type']);
    expect(entry!.config).toMatchObject({ type: 'stdio', command: STDIO.command, args: STDIO.args,
      env: STDIO.env, cwd: STDIO.cwd, exposure: 'direct', description: STDIO.label });
  });

  it('carries custom headers into http entries when configured', () => {
    const [entry] = subagentMcpEntries([HTTP_WITH_HEADERS]);
    const config = entry!.config as { headers?: Record<string, string> };
    expect(Object.keys(config).sort()).toEqual(['description', 'exposure', 'headers', 'type', 'url']);
    expect(config.headers).toEqual({ 'X-Api-Key': 'secret-value' });
    expect(config.headers).not.toBe(HTTP_WITH_HEADERS.headers); // copied, never shared
  });

  it('creates a headerless streamable HTTP transport without SSE reconnection (audit)', () => {
    const [entry] = subagentMcpEntries([HTTP]);
    const transport = subagentMcpTransportFactory(entry!, process.cwd(), undefined);
    expect(transport).toBeInstanceOf(StreamableHttpTransport);
    const http = transport as StreamableHttpTransport;
    expect(http.url.href).toBe(HTTP.url);
    expect(http.options.reconnect).toEqual({ maxRetries: 0 }); // a dropped stream stays dropped
    expect(http.options.headers).toBeUndefined(); // no Authorization or session header injection
    expect(http.options.authProvider).toBeUndefined(); // no OAuth hand-off
    expect(http.options.fetch).toBeUndefined();
  });

  it('creates stdio transports that spawn the configured command with piped stderr', () => {
    const [entry] = subagentMcpEntries([STDIO]);
    const transport = subagentMcpTransportFactory(entry!, process.cwd(), undefined);
    expect(transport).toBeInstanceOf(StdioTransport);
    const stdio = transport as StdioTransport;
    expect(stdio.options.command).toBe(STDIO.command);
    expect(stdio.options.args).toEqual(STDIO.args);
    expect(stdio.options.env).toEqual(STDIO.env);
    expect(stdio.options.cwd).toBe(STDIO.cwd);
    expect(stdio.options.stderr).toBe('pipe'); // server chatter never reaches the terminal
  });

  it('passes configured headers to the streamable transport', () => {
    const [entry] = subagentMcpEntries([HTTP_WITH_HEADERS]);
    const transport = subagentMcpTransportFactory(entry!, process.cwd(), undefined) as StreamableHttpTransport;
    expect(transport.options.headers).toEqual({ 'X-Api-Key': 'secret-value' });
  });

  it('rejects transports without a url or command outright', () => {
    const entryless = { name: 'broken', config: { type: 'http' }, source: 'test' } as unknown as McpServerEntry;
    expect(() => subagentMcpTransportFactory(entryless, process.cwd(), undefined)).toThrow('子代理 MCP 传输类型无效');
  });

  it('stays bare without servers and carries the bounded startup wait with codemode off', () => {
    expect(subagentMcpExtension([])).toBeUndefined();
    expect(SUBAGENT_MCP_STARTUP_WAIT_MS).toBe(5000);
    expect(typeof subagentMcpExtension([HTTP])).toBe('function'); // createMcpExtension returns the ExtensionFactory
    expect(typeof subagentMcpExtension([STDIO])).toBe('function');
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
    expect(text).toBe(`---\nname: ${SKILL.id}\ndescription: ${JSON.stringify(SKILL.description)}\n---\n${SKILL.body}\n`);
    for (const marker of CREDENTIAL_MARKERS) expect(text.toLowerCase()).not.toContain(marker.toLowerCase());
  });

  it('materializes nothing for an empty library', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'cloudhelm-skills-empty-'));
    cleanup.push(() => rm(workspace, { recursive: true, force: true }));
    expect(await materializeSubagentSkills(workspace, [])).toBeUndefined();
    expect(await readdir(workspace)).toEqual([]);
  });

  it('writes reviewed attachments as nested workspace files next to SKILL.md', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'cloudhelm-skills-files-'));
    cleanup.push(() => rm(workspace, { recursive: true, force: true }));
    const skill: SubagentSkillDocument = { ...SKILL, files: [
      { path: 'scripts/run.py', content: 'print("ok")\n' }, { path: 'notes/deep/a.md', content: '备注\n' }] };
    const directory = await materializeSubagentSkills(workspace, [skill]);
    expect(await readFile(join(directory!, SKILL.id, 'scripts', 'run.py'), 'utf8')).toBe('print("ok")\n');
    expect(await readFile(join(directory!, SKILL.id, 'notes', 'deep', 'a.md'), 'utf8')).toBe('备注\n');
  });
});
