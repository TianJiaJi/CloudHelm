import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { Type } from 'typebox';
import type { OperationExecutor, OperationResult, OperationScope, ProposedOperation } from '@cloudhelm/core';
import { structuredFileTargetOf, type BusinessTool, type ExecutionOptions } from '@cloudhelm/core';
import type { SafetyGate } from '@cloudhelm/application';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { openLocalUploadSource, type StreamingUploadResult } from './sftp-streaming-upload.js';

/** push_artifact: the subagent's single controlled remote-impact channel.
 * The host is bound at spawn time (never a parameter), the artifact must
 * live inside the agent's artifacts directory, and every push travels one
 * `kind:'upload'` operation through the unified SafetyGate — approval card
 * shows the pre-hashed bytes/sha256 — before the P4 streaming helper runs
 * the transfer with no size ceiling. */

export interface SubagentPushUploadOptions {
  localPath: string;
  /** Canonical remote directory; the helper re-verifies it before staging and rename. */
  directory: string;
  name: string;
  /** Approval-time pre-hash; a streamed mismatch aborts before the rename. */
  expectedSha256: string;
  /** Liveness guard; throwing aborts the transfer. */
  check(): void;
  /** Single-use dispatch claim, checked right before the create-only rename. */
  beforeCommit(): boolean;
}

/** Narrow SFTP upload port owned by the assembly (server); the tool never
 * touches the transport or credentials. */
export type SubagentPushUpload = (hostId: string, options: SubagentPushUploadOptions) => Promise<StreamingUploadResult>;

/** Structural subset of the operation feedback the push tool consumes. */
export interface SubagentPushFeedback {
  result?: OperationResult;
  isError: boolean;
  blockCode?: string;
  content: Array<{ type: 'text'; text: string }>;
}

export interface SubagentPushChannel {
  upload: SubagentPushUpload;
  ensureTerminal(hostId: string): Promise<string>;
  scope(host: RuntimeHost, terminalId: string, cwd: string): OperationScope;
  runOperation(gate: SafetyGate, operation: ProposedOperation, signal: AbortSignal | undefined,
    hostLabel: string): Promise<SubagentPushFeedback>;
  createGate(executor: OperationExecutor): SafetyGate;
  hostOf(hostId: string): RuntimeHost | undefined;
}

export interface SubagentPushContext {
  agentId: string;
  taskId: string;
  /** Bound at spawn; the model cannot choose a host. */
  targetHostId: string;
  artifactsDirectory: string;
  noteDenied(artifactPath: string): void;
  deniedCount(artifactPath: string): number;
  action(text: string, isError?: boolean, durationMs?: number): void;
}

export interface SubagentPushReceipt {
  status: 'uploaded' | 'exists' | 'denied' | 'failed';
  artifactPath: string;
  remotePath: string;
  bytes: number;
  sha256: string;
}

const parameters = Type.Object({
  artifactPath: Type.String({ minLength: 1, maxLength: 4096 }),
  remotePath: Type.String({ minLength: 2, maxLength: 4096 })
}, { additionalProperties: false });

interface PushParameters {
  artifactPath: string;
  remotePath: string;
}

const CONTROLS = /[\u0000-\u001f\u007f]/u;
/** A streaming push only fails when the link stops making progress for this
 * long; there is no total transfer deadline and no size ceiling. */
export const SUBAGENT_PUSH_ACTIVITY_TIMEOUT_MS = 60_000;
const PUSH_GUIDANCE = '推送收据请如实并入 submit_handoff（artifacts[].push 字段）。';

/** Executes the approved push with the streaming helper; nothing else. The
 * single-use file-start claim is consumed at the create-only rename, so
 * consumption attests the one remote mutation. */
class SubagentPushExecutor implements OperationExecutor {
  streamed?: StreamingUploadResult;

  constructor(private readonly deps: SubagentPushChannel) {}

  async execute(operation: ProposedOperation, _fingerprint: string, signal?: AbortSignal,
    options?: ExecutionOptions): Promise<OperationResult> {
    if (operation.kind !== 'upload') throw new Error('push executor only handles upload operations');
    const destination = path.posix.resolve(operation.scope.cwd, operation.remotePath);
    const name = path.posix.basename(destination);
    if (!name || name === '.' || name === '..') throw new Error('Invalid remote destination');
    const target = structuredFileTargetOf(operation);
    const check = (): void => {
      signal?.throwIfAborted();
      if (options?.isAuthorized?.() === false) throw new Error('推送授权已失效');
    };
    const streamed = this.streamed = await this.deps.upload(operation.scope.hostId, {
      localPath: operation.localPath,
      directory: path.posix.dirname(destination),
      name,
      expectedSha256: operation.contentSha256,
      check,
      beforeCommit: () => target === undefined || options?.claimFileStart === undefined || options.claimFileStart(target)
    });
    return this.toResult(operation, streamed);
  }

  private toResult(operation: ProposedOperation & { kind: 'upload' }, streamed: StreamingUploadResult): OperationResult {
    const base = { operationId: operation.id, logRef: operation.scope.terminalId };
    const refused = (stdoutTail: string, failureKind: OperationResult['failureKind'] = 'not-dispatched'): OperationResult =>
      ({ ...base, status: 'failed', effects: 'none', handoff: 'not-sent', businessStart: 'not-started', failureKind, stdoutTail });
    switch (streamed.status) {
      case 'uploaded':
        return { ...base, status: 'succeeded', exitCode: 0, effects: 'observed-change',
          handoff: 'handed-off', businessStart: 'started',
          stdoutTail: `已上传 ${operation.remotePath}：${streamed.bytes} 字节，sha256 ${streamed.sha256}。` };
      case 'exists':
        return refused('目标已存在，推送拒绝覆盖。');
      case 'hash-mismatch':
        return refused(`流式哈希 ${streamed.sha256 ?? 'unavailable'} 与审批时哈希不一致，已在改名前中止，目标未被写入。`);
      case 'local-file-error':
        return refused('本地产物无法读取（可能已变化），未发送任何内容。');
      case 'permission-denied':
        return refused('远端拒绝写入（权限不足），目标未被写入。', 'permission-denied');
      case 'claim-rejected':
        return refused('写入声明已被消费或与审批目标不一致，未发送。');
      default:
        // 'unconfirmed' never carries a remote attestation; treat as unknown, never as success.
        return { ...base, status: 'unknown', effects: 'possible', failureKind: 'unknown',
          stdoutTail: '推送结果未确认，请核验后再决定是否重试。' };
    }
  }
}

/** Approval-time pre-hash: one bounded sequential read of the artifact so the
 * approval card and the operation carry complete bytes/sha256. O_NOFOLLOW and
 * the identity re-check live in openLocalUploadSource. */
async function preHashArtifact(source: string): Promise<{ bytes: number; sha256: string }> {
  const opened = await openLocalUploadSource(source);
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let offset = 0;
    for (; offset < opened.size;) {
      const { bytesRead } = await opened.file.read(buffer, 0, Math.min(buffer.length, opened.size - offset), offset);
      if (bytesRead <= 0) throw new Error('本地产物在读取中发生变化');
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return { bytes: offset, sha256: hash.digest('hex') };
  } finally {
    await opened.file.close().catch(() => undefined);
  }
}

function receiptResult(receipt: SubagentPushReceipt, guidance: string, isError: boolean) {
  return { content: [{ type: 'text' as const, text: `推送收据：${JSON.stringify(receipt)}\n${guidance}` }],
    details: receipt, structuredContent: receipt, isError };
}

function guidanceFor(status: SubagentPushReceipt['status'], deniedCount: number): string {
  if (status === 'uploaded') return `推送成功。${PUSH_GUIDANCE}`;
  if (status === 'exists') return `目标已存在，未覆盖。可换 remotePath 重试或在收据中如实记录。${PUSH_GUIDANCE}`;
  if (status === 'denied') return deniedCount >= 2
    ? `同一产物已被拒绝 ${deniedCount} 次。必须先用 ask_main 请示获得明确许可，或在收据中如实放弃该产物的推送。${PUSH_GUIDANCE}`
    : `本次推送被拒绝，未执行。同一产物被拒绝达 2 次后须先 ask_main 请示。${PUSH_GUIDANCE}`;
  return `推送失败，未成功写入。请核对原因；不要原样盲目重试。${PUSH_GUIDANCE}`;
}

export function createSubagentPushTool(deps: SubagentPushChannel, context: SubagentPushContext): BusinessTool<PushParameters> {
  return {
    name: 'push_artifact', label: 'Push artifact to the target host', parameters, replay: 'never',
    description: '把 workspace artifacts/ 目录内的产物推送到 spawn 绑定的目标主机（唯一受控推送通道）。先在本地预计算 bytes/sha256 并经统一逐笔审批，审批通过后流式上传（无大小上限），边传边核对 sha256；拒绝覆盖已存在目标。返回推送收据 {status, artifactPath, remotePath, bytes, sha256}，须如实并入 submit_handoff 收据。',
    execute: async (callId, input, signal) => {
      const startedAt = Date.now();
      const mirror = (isError: boolean): void =>
        context.action(`push_artifact ${input.artifactPath} → ${input.remotePath}`, isError, Date.now() - startedAt);
      try {
        const host = deps.hostOf(context.targetHostId);
        if (!host) {
          mirror(true);
          return { content: [{ type: 'text', text: `推送失败：目标主机 ${context.targetHostId} 不在本对话内，推送通道不可用。${PUSH_GUIDANCE}` }],
            details: undefined, isError: true };
        }
        const remotePath = path.posix.normalize(input.remotePath);
        if (!path.posix.isAbsolute(remotePath) || CONTROLS.test(remotePath)) {
          mirror(true);
          return { content: [{ type: 'text', text: '推送失败：remotePath 必须是绝对路径且不含控制字符。' }], details: undefined, isError: true };
        }
        if (CONTROLS.test(input.artifactPath)) {
          mirror(true);
          return { content: [{ type: 'text', text: '推送失败：artifactPath 含控制字符。' }], details: undefined, isError: true };
        }
        // Artifact domain: realpath must stay inside the agent's artifacts directory.
        const artifactsRoot = await realpath(context.artifactsDirectory);
        const candidate = path.isAbsolute(input.artifactPath) ? input.artifactPath
          : path.join(context.artifactsDirectory, input.artifactPath);
        let artifact: string;
        try {
          artifact = await realpath(candidate);
        } catch {
          mirror(true);
          return { content: [{ type: 'text', text: `推送失败：产物不存在（${input.artifactPath}）。产物必须位于 artifacts/ 目录内。` }],
            details: undefined, isError: true };
        }
        if (artifact === artifactsRoot || !artifact.startsWith(artifactsRoot + path.sep)) {
          mirror(true);
          return { content: [{ type: 'text', text: '推送失败：artifactPath 经解析不在本代理 artifacts/ 目录内，拒绝推送。' }],
            details: undefined, isError: true };
        }
        const hashed = await preHashArtifact(artifact).catch(() => undefined);
        if (!hashed) {
          mirror(true);
          return { content: [{ type: 'text', text: '推送失败：产物无法读取（可能不是常规文件或已变化）。' }], details: undefined, isError: true };
        }
        const deniedCount = context.deniedCount(artifact);
        if (deniedCount >= 2) {
          mirror(true);
          const receipt: SubagentPushReceipt = { status: 'denied', artifactPath: input.artifactPath, remotePath,
            bytes: hashed.bytes, sha256: hashed.sha256 };
          return receiptResult(receipt, guidanceFor('denied', deniedCount), true);
        }
        const operation: ProposedOperation = { id: randomUUID(), kind: 'upload', localPath: artifact, localRoot: artifactsRoot,
          remotePath, size: hashed.bytes, contentSha256: hashed.sha256, delegationId: context.agentId, toolCallId: callId,
          scope: deps.scope(host, await deps.ensureTerminal(context.targetHostId), '/') };
        const executor = new SubagentPushExecutor(deps);
        const feedback = await deps.runOperation(deps.createGate(executor), operation, signal, host.label);
        const streamed = executor.streamed;
        if (streamed?.status === 'uploaded') {
          mirror(false);
          const receipt: SubagentPushReceipt = { status: 'uploaded', artifactPath: input.artifactPath, remotePath,
            bytes: streamed.bytes, sha256: streamed.sha256 ?? hashed.sha256 };
          return receiptResult(receipt, guidanceFor('uploaded', 0), false);
        }
        if (feedback.blockCode === 'human-denied') {
          context.noteDenied(artifact);
          const count = context.deniedCount(artifact);
          mirror(true);
          const receipt: SubagentPushReceipt = { status: 'denied', artifactPath: input.artifactPath, remotePath,
            bytes: hashed.bytes, sha256: hashed.sha256 };
          return receiptResult(receipt, guidanceFor('denied', count), true);
        }
        mirror(true);
        const receipt: SubagentPushReceipt = { status: streamed?.status === 'exists' ? 'exists' : 'failed',
          artifactPath: input.artifactPath, remotePath, bytes: hashed.bytes, sha256: hashed.sha256 };
        const reason = feedback.content.at(-1)?.text ?? '未知原因';
        return receiptResult(receipt, `${guidanceFor(receipt.status, 0)}\n原因摘要：${reason.slice(0, 800)}`, true);
      } catch (error) {
        mirror(true);
        return { content: [{ type: 'text', text: `推送失败（未派发或已被中止）：${error instanceof Error ? error.message : String(error)}。不要原样盲目重试。${PUSH_GUIDANCE}` }],
          details: undefined, isError: true };
      }
    }
  };
}
