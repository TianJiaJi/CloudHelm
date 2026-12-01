import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { OperationExecutor, OperationScope, ProposedOperation } from '@cloudhelm/core';
import type { SafetyGate } from '@cloudhelm/application';
import type { AppEvent, SubagentAgentRecord, SubagentReceipt } from '@cloudhelm/contracts';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { LocalAgentManager } from '../../../apps/desktop/src/worker/local-agent-manager.js';
import type { SubagentPushChannel, SubagentPushUploadOptions } from '../../../apps/desktop/src/worker/subagent-push-tool.js';
import type { StreamingUploadResult } from '../../../apps/desktop/src/worker/sftp-streaming-upload.js';
import { fixtureMessageText, openAiFixture } from '../../adapters/pi-session-fixture.js';

/** P11 acceptance walkthroughs. The scenarios are only two example uses of
 * one general-purpose local agent; the machinery under test is identical for
 * any briefing — nothing here is scenario-specific product code. */

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

function toolResult(request: Awaited<ReturnType<typeof openAiFixture>>['requests'][number], toolCallId: string): string {
  const message = request.messages.find((candidate) => candidate.role === 'tool' && candidate.tool_call_id === toolCallId);
  return message ? fixtureMessageText(message) : '';
}

function latestRecord(events: AppEvent[], agentId: string): SubagentAgentRecord | undefined {
  return events.filter((event): event is Extract<AppEvent, { type: 'subagent-agent' }> =>
    event.type === 'subagent-agent' && event.value.agentId === agentId).at(-1)?.value;
}

async function managerSetup(options: { reply: Parameters<typeof openAiFixture>[0]; push?: SubagentPushChannel }): Promise<{
  manager: LocalAgentManager; fixture: Awaited<ReturnType<typeof openAiFixture>>; events: AppEvent[]; storageDirectory: string
}> {
  const fixture = await openAiFixture(options.reply);
  cleanup.push(fixture.close);
  const storageDirectory = await mkdtemp(join(tmpdir(), 'cloudhelm-walkthrough-'));
  cleanup.push(() => rm(storageDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const events: AppEvent[] = [];
  const manager = new LocalAgentManager({
    taskId: 'task-1',
    storageDirectory: () => storageDirectory,
    profile: () => ({ provider: 'cloudhelm-custom', modelId: 'fixture', apiKey: 'key-only-in-memory', baseUrl: fixture.baseUrl }),
    reserve: () => {},
    assertTaskActive: () => {},
    hostExists: (hostId) => hostId === 'host-1',
    localScopes: () => [],
    downloadDirectory: () => undefined,
    resources: () => ({ mcpServers: [], skills: [] }),
    event: (event) => { events.push(structuredClone(event)); },
    parentTurnActive: () => false,
    ...(options.push ? { push: options.push } : {})
  });
  cleanup.push(() => manager.shutdown());
  return { manager, fixture, events, storageDirectory };
}

describe('P11 scenario walkthroughs (general local agent, two example uses)', () => {
  it('scenario one: the subagent drives its general local tools against a local HTTP target and closes the receipt loop', async () => {
    // A local HTTP fixture stands in for any network target the user's
    // machine can reach; the subagent discovers and fetches it with its own
    // general builtin tool surface.
    const hits: string[] = [];
    const body = '场景一数据就绪';
    const httpFixture = createServer((request, response) => {
      hits.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(body);
    });
    await new Promise<void>((resolve) => httpFixture.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => httpFixture.close(() => resolve())));
    const port = (httpFixture.address() as AddressInfo).port;
    const receipt: SubagentReceipt = { kind: 'research',
      conclusion: `本地服务返回：${body}`,
      evidence: [`curl 已取回 http://127.0.0.1:${port}/scenario-one`],
      alternatives: ['无'], validity: '适用于当前本地网络' };
    let request = 0;
    const f = await managerSetup({
      reply: async () => {
        request += 1;
        if (request === 1) return { calls: [{ id: 'b1', name: 'bash',
          arguments: { command: `curl -s http://127.0.0.1:${port}/scenario-one` } }] };
        return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(receipt) }] };
      }
    });
    const { agentId } = f.manager.spawn({ briefing: `用本地工具调查 http://127.0.0.1:${port}/scenario-one 并汇报内容。`, kind: 'research' });
    const outcome = await f.manager.wait(agentId, 20_000);
    // The real local tool loop closed: the HTTP fixture saw the request and
    // the tool result carries the fetched body into the next model turn.
    expect(hits).toEqual(['/scenario-one']);
    expect(toolResult(f.fixture.requests[1]!, 'b1')).toContain(body);
    expect(outcome).toEqual({ status: 'done', receipt });
    expect(latestRecord(f.events, agentId)?.usage).toEqual({ builtinActions: 1, pushActions: 0, askActions: 0, singleReadLookup: false });
  });

  it('scenario two: interleaved spawn → remote preparation → wait merge with a complete push approval card and receipt verification', async () => {
    const content = '场景二备货产物';
    const digest = sha256(content);
    const receipt: SubagentReceipt = { kind: 'prepare',
      artifacts: [{ path: 'report.md', bytes: Buffer.byteLength(content), sha256: digest,
        push: { status: 'uploaded', remotePath: '/srv/scenario-two/report.md', bytes: Buffer.byteLength(content), sha256: digest } }],
      verification: { checks: ['推送后哈希核对'], results: `远端收字节与 sha256 一致（${digest.slice(0, 12)}…）` },
      modifications: ['生成 report.md 并推送至 /srv/scenario-two/report.md'] };
    const uploads: Array<{ hostId: string; options: SubagentPushUploadOptions }> = [];
    const operations: ProposedOperation[] = [];
    let executor: OperationExecutor | undefined;
    const push: SubagentPushChannel = {
      upload: async (hostId, options) => {
        uploads.push({ hostId, options });
        return { status: 'uploaded', bytes: Buffer.byteLength(content), sha256: digest } satisfies StreamingUploadResult;
      },
      ensureTerminal: async (hostId) => `term-${hostId}`,
      scope: (host, terminalId, cwd) => ({ taskId: 'task-1', goal: '测试', hostId: host.id, cwd,
        runAs: host.username, loginAs: host.username, terminalId, terminalGeneration: 1, policyRevision: 1,
        allowedWorkingRoots: [], protectedPaths: [] } as OperationScope),
      runOperation: async (gate, operation, signal) => {
        operations.push(operation);
        const result = await executor!.execute(operation, 'fingerprint', signal, {});
        return { result, isError: result.status !== 'succeeded', content: [{ type: 'text', text: result.stdoutTail }] };
      },
      createGate: (created) => { executor = created; return {} as SafetyGate; },
      hostOf: (hostId) => hostId === 'host-1'
        ? { id: 'host-1', label: 'Host One', username: 'admin' } as RuntimeHost : undefined
    };
    // The first model response stays gated: spawn returns immediately, the
    // main agent keeps working (here: staging the artifact), and only then
    // does the subagent's push reach the approval card.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    cleanup.push(releaseFirst);
    let request = 0;
    let agentId = '';
    const f = await managerSetup({
      reply: async () => {
        request += 1;
        if (request === 1) {
          await firstGate;
          return { calls: [{ id: 'p1', name: 'push_artifact',
            arguments: { artifactPath: 'report.md', remotePath: '/srv/scenario-two/report.md' } }] };
        }
        return { calls: [{ id: 'h1', name: 'submit_handoff', arguments: structuredClone(receipt) }] };
      },
      push
    });
    ({ agentId } = f.manager.spawn({ briefing: '备货 report.md 并推送到远端。', targetHostId: 'host-1', kind: 'prepare' }));
    // Interleaved window: spawn already returned, the subagent turn is held,
    // the main agent stages its own preparation (and the artifact the
    // subagent will push) while wait reports running.
    await mkdir(path.join(f.storageDirectory, 'subagents', agentId, 'artifacts'), { recursive: true });
    await writeFile(path.join(f.storageDirectory, 'subagents', agentId, 'artifacts', 'report.md'), content);
    await writeFile(path.join(f.storageDirectory, 'staging.txt'), '主代理自己的准备工作');
    const interim = await f.manager.wait(agentId, 300);
    expect(interim).toMatchObject({ status: 'running' });
    releaseFirst();
    const outcome = await f.manager.wait(agentId, 20_000);
    expect(outcome).toEqual({ status: 'done', receipt });
    // The approval card carried the complete bytes and sha256 before upload.
    expect(operations).toHaveLength(1);
    const card = operations[0]!;
    expect(card.kind).toBe('upload');
    if (card.kind === 'upload') {
      expect(card.size).toBe(Buffer.byteLength(content));
      expect(card.contentSha256).toBe(digest);
      expect(card.remotePath).toBe('/srv/scenario-two/report.md');
      expect(card.delegationId).toBe(agentId);
    }
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ hostId: 'host-1' });
    expect(uploads[0]!.options).toMatchObject({ directory: '/srv/scenario-two', name: 'report.md', expectedSha256: digest });
    // Receipt verification: outcome already deep-equals the receipt; assert
    // the mirrored push result carries the uploaded values.
    expect(receipt.kind).toBe('prepare');
    const artifact = receipt.kind === 'prepare' ? receipt.artifacts[0]! : undefined;
    expect(artifact?.push).toEqual({ status: 'uploaded', remotePath: '/srv/scenario-two/report.md',
      bytes: Buffer.byteLength(content), sha256: digest });
    expect(latestRecord(f.events, agentId)?.usage).toEqual({ builtinActions: 0, pushActions: 1, askActions: 0, singleReadLookup: false });
    expect(toolResult(f.fixture.requests[1]!, 'p1')).toContain('"status":"uploaded"');
  });
});
