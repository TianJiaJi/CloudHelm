import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, stat as statLocalFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Type, type Static } from 'typebox';
import { OutputRedactor, prepareFileEdit, redactOutput,
  FILE_READ_DEFAULT_BYTES, FILE_RENAME_SUFFIX_LIMIT, FILE_REDACTED_NOTE, FILE_TOOL_MAX_BYTES,
  type BusinessTool, type FileFactReceipt, type FileInspection, type FileReadReceipt, type ProposedOperation } from '@cloudhelm/core';
import type { SafetyGate } from '@cloudhelm/application';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import type { RemoteToolDependencies } from './remote-tool-dependencies.js';
import { RemoteFileIoError, type RemoteFileIo } from './remote-file-io.js';
import { assertRemoteReadAllowed, RemoteReadPolicyError, resolveRemoteReadTarget } from './remote-read-guard.js';

type Reply = { content: Array<{ type: 'text'; text: string }>; details: unknown; structuredContent?: unknown; isError?: boolean };

const INTERIM_DESCRIPTION = '远端文件的 SFTP 辅助通道（v1.3）：终端是主执行面，常规查看、普通写入与编辑优先用单条终端命令；本通道主场景是过长内容与二进制的写入/上传，读取、列举与下载为辅助能力。read 读取有界文本（默认 128KiB、上限 1MiB，可 offset 续读；二进制、超限与续读返回事实收据）；write 写入不超过 1MiB 的文本（目标已存在时按 conflict 策略 error/skip/rename/overwrite 处理，overwrite 复用经审核的元数据保持替换）；upload 从用户已选本地源上传（同样受 1MiB 与 conflict 策略约束）；download 把远端常规文件流式下载到任务私有目录（无大小上限，链路停滞才会失败；下载前 size 已知，预计超过 1GiB 时先用一句话向用户确认再下载，收据含本地绝对路径与 sha256）；delete 删除常规文件（保留私有恢复副本）；ls 列目录（每页 500 项，携带 nextCursor 时继续向后翻页，直到无 nextCursor 即完整）；mkdir 递归创建目录。identity=root 时优先复用已确认的 root 会话，登录用户本身是 root 则走普通通道，否则请求建立 root SSH 会话（用户确认、凭据只进私有窗口）。所有远端变更经 SafetyGate；事实收据与操作反馈是唯一事实来源，不重放未知结果。';

const parameters = Type.Object({
  action: Type.Union([Type.Literal('read'), Type.Literal('write'), Type.Literal('upload'), Type.Literal('download'),
    Type.Literal('delete'), Type.Literal('ls'), Type.Literal('mkdir')]),
  hostId: Type.String({ minLength: 1, maxLength: 128 }),
  path: Type.String({ minLength: 1, maxLength: 4096 }),
  identity: Type.Optional(Type.Union([Type.Literal('login'), Type.Literal('root')])),
  conflict: Type.Optional(Type.Union([Type.Literal('error'), Type.Literal('skip'), Type.Literal('rename'), Type.Literal('overwrite')])),
  content: Type.Optional(Type.String({ maxLength: FILE_TOOL_MAX_BYTES })),
  localPath: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_073_741_824 })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: FILE_TOOL_MAX_BYTES })),
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 16 }))
}, { additionalProperties: false });

type FileParameters = Static<typeof parameters>;

/** Pre-dispatch policy refusal: nothing was sent, the receipt is the whole outcome. */
class FilePolicyError extends Error {
  constructor(readonly path: string, readonly code: string, message: string) { super(message); }
}

export interface FileToolExtras {
  io: RemoteFileIo;
  /** Absolute task-private directory for downloads; absent disables download. */
  downloadDirectory?: string;
}

export function createFileTool(deps: RemoteToolDependencies, gate: SafetyGate, extras: FileToolExtras): BusinessTool<FileParameters> {
  const uidProbes = new Map<string, number>();
  const quote = (text: string) => `'${text.replace(/'/gu, `'"'"'`)}'`;
  const receipt = (value: FileFactReceipt): Reply => {
    const isError = ['conflict', 'not-a-regular-file', 'not-a-directory', 'file-too-large', 'permission-denied', 'unavailable'].includes(value.status);
    return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value, structuredContent: value, ...(isError ? { isError: true } : {}) };
  };
  const failure = (error: unknown): Reply => {
    if (error instanceof FilePolicyError)
      return receipt({ status: 'permission-denied', path: error.path, reason: error.code });
    if (error instanceof RemoteFileIoError)
      return receipt({ status: 'unavailable', path: '', reason: error.code });
    return { content: [{ type: 'text', text: `file: ${redactOutput(error instanceof Error ? error.message : String(error))}` }], details: undefined, isError: true };
  };
  const resolveTarget = (rawPath: string): string => {
    try { return resolveRemoteReadTarget(rawPath, '/'); }
    catch (error) {
      if (error instanceof RemoteReadPolicyError) throw new FilePolicyError(rawPath, error.code, error.message);
      throw error;
    }
  };
  const assertReadable = (host: RuntimeHost, target: string): void => {
    try { assertRemoteReadAllowed(target, host.protectedReadPaths ?? host.protectedPaths); }
    catch (error) {
      if (error instanceof RemoteReadPolicyError) throw new FilePolicyError(target, error.code, error.message);
      throw error;
    }
  };
  /** root 解析：已确认会话 → 登录即 root → 请求 root SSH 会话；拒绝即收据。 */
  const rootChannel = async (action: string, host: RuntimeHost, target: string, signal?: AbortSignal): Promise<{ sessionId?: string }> => {
    const confirmed = deps.confirmedRootSessions?.().find((session) => session.hostId === host.id && session.method === 'ssh');
    if (confirmed) {
      try { await deps.ensureTerminal(host.id, confirmed.sessionId); return { sessionId: confirmed.sessionId }; }
      catch { /* expired; continue below */ }
    }
    if (deps.probeExec && !uidProbes.has(host.id)) {
      try {
        const probe = await deps.probeExec(host.id, 'id -u');
        if (probe.exitCode === 0 && probe.output.trim() === '0') uidProbes.set(host.id, 0);
      } catch { /* probe unavailable; continue */ }
    }
    if (uidProbes.get(host.id) === 0) return {};
    if (!deps.requestRoot) throw new FilePolicyError(target, 'root-channel-unavailable', 'Root file channel unavailable');
    const session = await deps.requestRoot(host, `file ${action} ${target}`, '/', `file 工具需要 root 权限执行 ${action}`, signal, 'ssh');
    if (typeof session !== 'object' || session === null || !('sessionId' in session) || typeof session.sessionId !== 'string')
      throw new FilePolicyError(target, 'root-session-unavailable', 'Root SSH session was not established');
    return { sessionId: session.sessionId };
  };
  const terminalFor = async (host: RuntimeHost, channel: { sessionId?: string }): Promise<string> =>
    channel.sessionId !== undefined ? deps.ensureTerminal(host.id, channel.sessionId) : deps.ensureTerminal(host.id);
  const dispatchWriteNew = async (id: string, host: RuntimeHost, target: string, content: string,
    channel: { sessionId?: string }, signal?: AbortSignal): Promise<Reply> => {
    const operation: ProposedOperation = { id: randomUUID(), kind: 'write-file', path: target, content,
      delegationId: randomUUID(), toolCallId: id, scope: deps.scope(host, await terminalFor(host, channel), '/') };
    return deps.runOperation(gate, operation, signal, host.label);
  };
  /** overwrite 复用 Route A 已验证替换：先经审核 inspect，再以完整 diff 提交 apply。 */
  const overwriteFlow = async (id: string, host: RuntimeHost, target: string, content: string,
    channel: { sessionId?: string }, signal?: AbortSignal): Promise<Reply> => {
    const scope = deps.scope(host, await terminalFor(host, channel), '/');
    let snapshot: FileInspection | undefined;
    const inspection = await deps.runOperation(gate, { id: randomUUID(), kind: 'inspect-file', path: target, scope }, signal, host.label,
      (value) => { snapshot = value; });
    if (inspection.isError || !snapshot) return inspection;
    const redactor = new OutputRedactor(FILE_TOOL_MAX_BYTES);
    const safe = redactor.push(snapshot.content) + redactor.finish();
    if (safe !== snapshot.content)
      return receipt({ status: 'unavailable', path: target, reason: 'content-redacted' });
    const prepared = prepareFileEdit({ content: snapshot.content, sha256: snapshot.sha256, truncated: false },
      snapshot.sha256, snapshot.content, content);
    if (prepared.kind === 'refused') return receipt({ status: 'unavailable', path: target, reason: prepared.code });
    const operation: ProposedOperation = { id: randomUUID(), kind: 'write-file', path: target, content,
      delegationId: randomUUID(), toolCallId: id, scope, expectedSha256: snapshot.sha256,
      fileEdit: { version: 1, action: 'apply', transactionId: randomUUID(),
        expectedMetadataDigest: snapshot.metadataDigest, expectedAttributeDigest: snapshot.attributeDigest,
        expectedExecutionUid: snapshot.executionUid, diff: prepared.diff } };
    return deps.runOperation(gate, operation, signal, host.label);
  };
  const freeSuffix = async (host: RuntimeHost, target: string, sessionId?: string): Promise<string | undefined> => {
    const directory = path.posix.dirname(target), base = path.posix.basename(target);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base, extension = dot > 0 ? base.slice(dot) : '';
    for (let index = 1; index <= FILE_RENAME_SUFFIX_LIMIT; index++) {
      const candidate = path.posix.join(directory, `${stem}-${index}${extension}`);
      if (!await extras.io.stat(host.id, candidate, sessionId)) return candidate;
    }
    return undefined;
  };
  const binaryReceipt = (target: string, totalBytes: number, bytes?: Buffer): Reply => receipt({
    status: 'binary', path: target, totalBytes,
    ...(bytes !== undefined && bytes.length === totalBytes ? { sha256: createHash('sha256').update(bytes).digest('hex') } : {}) });
  const isBinary = (bytes: Buffer): boolean =>
    bytes.includes(0) || !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
  const windowRead = async (host: RuntimeHost, target: string, offset: number, maxBytes: number,
    sessionId: string | undefined): Promise<Reply> => {
    const range = await extras.io.readRange(host.id, target, offset, maxBytes, sessionId);
    if (!range) return receipt({ status: 'path-not-found', path: target });
    if (isBinary(range.bytes)) return binaryReceipt(target, range.stat.size, range.bytes);
    const text = range.bytes.toString('utf8');
    const redactor = new OutputRedactor(FILE_TOOL_MAX_BYTES);
    const safe = redactor.push(text) + redactor.finish();
    const redacted = safe !== text;
    const complete = offset === 0 && !redacted && range.bytes.length === range.stat.size;
    const result: FileReadReceipt = { status: 'read', path: target, offset, bytes: range.bytes.length,
      totalBytes: range.stat.size, truncated: range.bytes.length < range.stat.size || offset > 0,
      redacted, binary: false,
      ...(complete ? { sha256: createHash('sha256').update(range.bytes).digest('hex') } : {}) };
    return { content: [{ type: 'text', text: `[file.read ${JSON.stringify(result)}]\n${safe}${redacted ? `\n${FILE_REDACTED_NOTE}` : ''}` }],
      details: result, structuredContent: { ...result, content: safe } };
  };
  /** 审计读失败后的二进制甄别：缺失/二进制给事实收据，其余保持原错误。 */
  const describeReadFailure = async (host: RuntimeHost, target: string, error: unknown): Promise<Reply> => {
    try {
      const statValue = await extras.io.stat(host.id, target);
      if (!statValue) return receipt({ status: 'path-not-found', path: target });
      if (statValue.kind !== 'file') return receipt({ status: 'not-a-regular-file', path: target });
      if (statValue.size <= FILE_TOOL_MAX_BYTES) {
        const range = await extras.io.readRange(host.id, target, 0, Math.min(statValue.size, FILE_TOOL_MAX_BYTES));
        if (range && isBinary(range.bytes)) return binaryReceipt(target, statValue.size, range.bytes);
      }
    } catch { /* describe failure keeps the original error */ }
    return { content: [{ type: 'text', text: `file: ${redactOutput(error instanceof Error ? error.message : String(error))}` }], details: undefined, isError: true };
  };
  const actions: Record<FileParameters['action'], (id: string, host: RuntimeHost, params: FileParameters, signal?: AbortSignal) => Promise<Reply>> = {
    read: async (_id, host, params, signal) => {
      const target = resolveTarget(params.path);
      assertReadable(host, target);
      const maxBytes = Math.min(params.maxBytes ?? FILE_READ_DEFAULT_BYTES, FILE_TOOL_MAX_BYTES);
      const offset = params.offset ?? 0;
      const channel = params.identity === 'root' ? await rootChannel('read', host, target, signal) : {};
      if (channel.sessionId === undefined && offset === 0 && deps.readRemoteFile) {
        try {
          const snapshot = await deps.readRemoteFile(host.id, target, '/', signal, maxBytes);
          if (!snapshot.truncated) {
            const redacted = snapshot.redacted === true;
            const result: FileReadReceipt = { status: 'read', path: target, offset: 0, bytes: snapshot.bytes,
              totalBytes: snapshot.bytes, truncated: false, redacted, binary: false,
              ...(redacted || snapshot.sha256 === undefined ? {} : { sha256: snapshot.sha256 }) };
            return { content: [{ type: 'text', text: `[file.read ${JSON.stringify(result)}]\n${snapshot.content}` }],
              details: result, structuredContent: { ...result, content: snapshot.content } };
          }
        } catch (error) { return describeReadFailure(host, target, error); }
      }
      return windowRead(host, target, offset, maxBytes, channel.sessionId);
    },
    write: async (id, host, params, signal) => {
      const target = resolveTarget(params.path);
      if (params.content === undefined) throw new Error('file: content is required for write');
      if (Buffer.byteLength(params.content) > FILE_TOOL_MAX_BYTES)
        return receipt({ status: 'file-too-large', path: target, bytes: Buffer.byteLength(params.content), maxBytes: FILE_TOOL_MAX_BYTES });
      const channel = params.identity === 'root' ? await rootChannel('write', host, target, signal) : {};
      const statValue = await extras.io.stat(host.id, target, channel.sessionId);
      if (!statValue) return dispatchWriteNew(id, host, target, params.content, channel, signal);
      if (statValue.kind !== 'file') return receipt({ status: 'not-a-regular-file', path: target });
      switch (params.conflict ?? 'error') {
        case 'error': return receipt({ status: 'conflict', path: target, strategy: 'error' });
        case 'skip': return receipt({ status: 'skipped', path: target, strategy: 'skip' });
        case 'rename': {
          const renamed = await freeSuffix(host, target, channel.sessionId);
          if (!renamed) return receipt({ status: 'unavailable', path: target, reason: 'rename-exhausted' });
          return dispatchWriteNew(id, host, renamed, params.content, channel, signal);
        }
        default: return overwriteFlow(id, host, target, params.content, channel, signal);
      }
    },
    upload: async (id, host, params, signal) => {
      const target = resolveTarget(params.path);
      if (params.localPath === undefined) throw new Error('file: localPath is required for upload');
      const channel = params.identity === 'root' ? await rootChannel('upload', host, target, signal) : {};
      const local = await deps.localFiles.read(params.localPath, signal);
      const statValue = await extras.io.stat(host.id, target, channel.sessionId);
      if (!statValue) {
        const operation: ProposedOperation = { id: randomUUID(), kind: 'upload', localPath: params.localPath,
          localRoot: local.scope.path, remotePath: target, size: local.data.length,
          contentSha256: createHash('sha256').update(local.data).digest('hex'),
          delegationId: randomUUID(), toolCallId: id, scope: deps.scope(host, await terminalFor(host, channel), '/') };
        return deps.runOperation(gate, operation, signal, host.label);
      }
      if (statValue.kind !== 'file') return receipt({ status: 'not-a-regular-file', path: target });
      switch (params.conflict ?? 'error') {
        case 'error': return receipt({ status: 'conflict', path: target, strategy: 'error' });
        case 'skip': return receipt({ status: 'skipped', path: target, strategy: 'skip' });
        case 'rename': {
          const renamed = await freeSuffix(host, target, channel.sessionId);
          if (!renamed) return receipt({ status: 'unavailable', path: target, reason: 'rename-exhausted' });
          const operation: ProposedOperation = { id: randomUUID(), kind: 'upload', localPath: params.localPath,
            localRoot: local.scope.path, remotePath: renamed, size: local.data.length,
            contentSha256: createHash('sha256').update(local.data).digest('hex'),
            delegationId: randomUUID(), toolCallId: id, scope: deps.scope(host, await terminalFor(host, channel), '/') };
          return deps.runOperation(gate, operation, signal, host.label);
        }
        default: {
          const text = local.data.toString('utf8');
          if (local.data.length > FILE_TOOL_MAX_BYTES || isBinary(local.data))
            return receipt({ status: 'unavailable', path: target, reason: 'binary-overwrite-unsupported' });
          return overwriteFlow(id, host, target, text, channel, signal);
        }
      }
    },
    download: async (_id, host, params, signal) => {
      const target = resolveTarget(params.path);
      assertReadable(host, target);
      if (!extras.downloadDirectory) return receipt({ status: 'unavailable', path: target, reason: 'download-directory-unavailable' });
      const channel = params.identity === 'root' ? await rootChannel('download', host, target, signal) : {};
      const statValue = await extras.io.stat(host.id, target, channel.sessionId);
      if (!statValue) return receipt({ status: 'path-not-found', path: target });
      if (statValue.kind !== 'file') return receipt({ status: 'not-a-regular-file', path: target });
      const directory = extras.downloadDirectory;
      await mkdir(directory, { recursive: true });
      const base = path.posix.basename(target).replace(/[\u0000-\u001f\u007f/\\]/gu, '_').trim();
      const safeBase = base === '' || base === '.' || base === '..' ? 'download' : base.slice(0, 200);
      let localPath = path.join(directory, safeBase);
      while (await statLocalFile(localPath).then(() => true, () => false)) {
        const dot = safeBase.lastIndexOf('.');
        const name = `${Math.floor(Math.random() * 1_000_000)}-${dot > 0 ? safeBase.slice(0, dot) : safeBase}${dot > 0 ? safeBase.slice(dot) : ''}`;
        localPath = path.join(directory, name);
      }
      const handle = await open(localPath, 'w', 0o600);
      try {
        const result = await extras.io.download(host.id, target, { signal,
          sink: async (chunk) => { await handle.write(chunk); } }, channel.sessionId);
        await handle.close();
        const downloaded = { status: 'downloaded' as const, remotePath: target, localPath,
          bytes: result.bytes, sha256: result.sha256 };
        return { content: [{ type: 'text', text: `[file.download ${JSON.stringify(downloaded)}]` }],
          details: downloaded, structuredContent: downloaded };
      } catch (error) {
        await handle.close().catch(() => undefined);
        await unlink(localPath).catch(() => undefined);
        throw error;
      }
    },
    delete: async (id, host, params, signal) => {
      const target = resolveTarget(params.path);
      const channel = params.identity === 'root' ? await rootChannel('delete', host, target, signal) : {};
      const statValue = await extras.io.stat(host.id, target, channel.sessionId);
      if (!statValue) return receipt({ status: 'path-not-found', path: target });
      if (statValue.kind !== 'file') return receipt({ status: 'not-a-regular-file', path: target });
      const operation: ProposedOperation = { id: randomUUID(), kind: 'delete-path', path: target,
        delegationId: randomUUID(), toolCallId: id, scope: deps.scope(host, await terminalFor(host, channel), '/') };
      return deps.runOperation(gate, operation, signal, host.label);
    },
    ls: async (_id, host, params, signal) => {
      const target = resolveTarget(params.path);
      const channel = params.identity === 'root' ? await rootChannel('ls', host, target, signal) : {};
      const result = await extras.io.list(host.id, target, channel.sessionId, params.cursor);
      if (!result) return receipt({ status: 'path-not-found', path: target });
      const listed = { status: 'listed' as const, path: target, entries: result.entries, truncated: result.truncated,
        ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}) };
      return { content: [{ type: 'text', text: `[file.ls ${JSON.stringify({ status: 'listed', path: target, truncated: result.truncated,
        ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}), entries: result.entries.length })}]\n${JSON.stringify(result.entries)}` }],
        details: listed, structuredContent: listed };
    },
    mkdir: async (id, host, params, signal) => {
      const target = resolveTarget(params.path);
      const channel = params.identity === 'root' ? await rootChannel('mkdir', host, target, signal) : {};
      const operation: ProposedOperation = { id: randomUUID(), kind: 'command',
        command: `mkdir -p -- ${quote(target)}`, delegationId: randomUUID(), toolCallId: id,
        scope: deps.scope(host, await terminalFor(host, channel), '/') };
      return deps.runOperation(gate, operation, signal, host.label);
    },
  };
  return {
    name: 'file', label: 'Managed remote files: read, write, transfer and directory facts',
    description: INTERIM_DESCRIPTION, parameters, replay: 'never',
    execute: async (id, params, signal) => {
      const host = deps.hosts.find((candidate) => candidate.id === params.hostId);
      if (!host) return { content: [{ type: 'text', text: 'Host is outside the conversation authorization scope' }],
        details: { code: 'out-of-scope-host' }, isError: true };
      try {
        return await actions[params.action](id, host, params, signal);
      } catch (error) {
        return failure(error);
      }
    }
  };
}
