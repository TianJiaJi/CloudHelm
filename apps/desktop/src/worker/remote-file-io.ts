import { createHash } from 'node:crypto';
import type { SFTPWrapper, Stats } from 'ssh2';
import type { RemoteFileEntry, RemoteFileStat } from '@cloudhelm/core';
import type { SshTransport } from '@cloudhelm/adapters';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { FILE_LIST_MAX_ENTRIES } from '@cloudhelm/core';
import { assertRemoteReadAllowed } from './remote-read-guard.js';
import type { PrivilegedRuntime } from './privileged-runtime.js';

/** File I/O port failures carry a stable code; receipts and receipts mapping
 * live in the tool, the port only reports transport-level facts. */
export class RemoteFileIoError extends Error {
  constructor(readonly code:
    | 'host-not-found'
    | 'invalid-path'
    | 'path-not-found'
    | 'not-a-regular-file'
    | 'not-a-directory'
    | 'file-too-large'
    | 'root-channel-unavailable', message: string) {
    super(message);
  }
}

export interface RemoteFileRangeRead {
  bytes: Buffer;
  stat: RemoteFileStat;
}

export interface RemoteFileListResult {
  entries: RemoteFileEntry[];
  truncated: boolean;
  /** Opaque cursor for the next page; absent when the listing is complete. */
  nextCursor?: string;
}

export interface RemoteFileDownloadOptions {
  /** Optional transport ceiling; absent means unbounded — the link and disk are
   *  the only limits, an SFTP stall trips the activity timeout instead. */
  maxBytes?: number;
  sink: (chunk: Buffer) => Promise<void>;
  signal?: AbortSignal;
}

export interface RemoteFileDownloadResult {
  bytes: number;
  sha256: string;
  stat: RemoteFileStat;
}

/** SFTP-backed metadata and content reads for the file tool. Login identity
 * rides the ordinary transport; a confirmed root SSH session routes through
 * PrivilegedRuntime.rootSftp. Content reads enforce the remote read guard
 * (protected trees and credential files) inside this port. */
export interface RemoteFileIo {
  stat(hostId: string, path: string, sessionId?: string): Promise<RemoteFileStat | undefined>;
  readRange(hostId: string, path: string, offset: number, maxBytes: number, sessionId?: string): Promise<RemoteFileRangeRead | undefined>;
  list(hostId: string, path: string, sessionId?: string, cursor?: string): Promise<RemoteFileListResult | undefined>;
  download(hostId: string, path: string, options: RemoteFileDownloadOptions, sessionId?: string): Promise<RemoteFileDownloadResult>;
}

const CHUNK_BYTES = 64 * 1024;
/** A streaming transfer only fails when the link stops making progress for
 *  this long; there is no total transfer deadline and no size ceiling. */
const TRANSFER_ACTIVITY_TIMEOUT_MS = 60_000;

const lstatOptional = (sftp: SFTPWrapper, remotePath: string): Promise<Stats | undefined> =>
  new Promise((resolve, reject) => sftp.lstat(remotePath, (error, stat) => {
    if (!error) resolve(stat);
    else if ('code' in error && error.code === 2) resolve(undefined);
    else reject(error);
  }));

const openFile = (sftp: SFTPWrapper, remotePath: string): Promise<Buffer> =>
  new Promise((resolve, reject) => sftp.open(remotePath, 'r', (error, handle) => error ? reject(error) : resolve(handle)));

const fstatFile = (sftp: SFTPWrapper, handle: Buffer): Promise<Stats> =>
  new Promise((resolve, reject) => sftp.fstat(handle, (error, stat) => error ? reject(error) : resolve(stat)));

const readFileChunk = (sftp: SFTPWrapper, handle: Buffer, buffer: Buffer, length: number, position: number): Promise<number> =>
  new Promise((resolve, reject) => sftp.read(handle, buffer, 0, length, position, (error, bytesRead) =>
    error ? reject(error) : resolve(bytesRead)));

const closeFile = (sftp: SFTPWrapper, handle: Buffer): Promise<void> =>
  new Promise((resolve, reject) => sftp.close(handle, (error) => error ? reject(error) : resolve()));

const readdirDirectory = (sftp: SFTPWrapper, remotePath: string): Promise<{ filename: string; attrs: Stats }[]> =>
  new Promise((resolve, reject) => sftp.readdir(remotePath, (error, list) => error ? reject(error) : resolve(list ?? [])));

function toStat(stat: Stats): RemoteFileStat {
  return {
    kind: stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'symlink' : stat.isFile() ? 'file' : 'other',
    size: stat.size,
    mode: stat.mode & 0o7777,
    uid: stat.uid,
    gid: stat.gid,
    mtimeMs: stat.mtime * 1000,
  };
}

function requireRegularFile(stat: Stats, path: string): void {
  if (!stat.isFile() || stat.isSymbolicLink()) throw new RemoteFileIoError('not-a-regular-file', `Not a regular file: ${path}`);
}

function requireDirectory(stat: Stats, path: string): void {
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new RemoteFileIoError('not-a-directory', `Not a directory: ${path}`);
}

export interface RemoteFileIoDeps {
  taskId: string;
  hosts: RuntimeHost[];
  ssh: SshTransport;
  privileged?: PrivilegedRuntime;
}

export function createRemoteFileIo(deps: RemoteFileIoDeps): RemoteFileIo {
  const hostOf = (hostId: string): RuntimeHost => {
    const host = deps.hosts.find((item) => item.id === hostId);
    if (!host) throw new RemoteFileIoError('host-not-found', `Host not found: ${hostId}`);
    return host;
  };
  const requireReadable = (host: RuntimeHost, target: string): void => {
    assertRemoteReadAllowed(target, host.protectedReadPaths ?? host.protectedPaths);
  };
  const withSftp = <T>(hostId: string, sessionId: string | undefined,
    work: (sftp: SFTPWrapper, touch?: () => void) => Promise<T>, activityTimeoutMs?: number): Promise<T> => {
    if (sessionId === undefined) return deps.ssh.withSftpSession(hostId, (sftp, _assertActive, touch) => work(sftp, touch), undefined, undefined, activityTimeoutMs);
    if (!deps.privileged) throw new RemoteFileIoError('root-channel-unavailable', 'Root file channel unavailable');
    return deps.privileged.rootSftp(deps.taskId, sessionId, hostId, (sftp, _assertActive, touch) => work(sftp, touch), activityTimeoutMs);
  };
  const requireOffset = (offset: number): void => {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RemoteFileIoError('invalid-path', 'Invalid read offset');
  };
  return {
    async stat(hostId, path, sessionId) {
      hostOf(hostId);
      return withSftp(hostId, sessionId, async (sftp) => {
        const stat = await lstatOptional(sftp, path);
        return stat ? toStat(stat) : undefined;
      });
    },
    async readRange(hostId, path, offset, maxBytes, sessionId) {
      requireOffset(offset);
      requireReadable(hostOf(hostId), path);
      return withSftp(hostId, sessionId, async (sftp) => {
        const stat = await lstatOptional(sftp, path);
        if (!stat) return undefined;
        requireRegularFile(stat, path);
        const handle = await openFile(sftp, path);
        try {
          const live = await fstatFile(sftp, handle);
          requireRegularFile(live, path);
          const chunks: Buffer[] = [];
          let position = offset, total = 0;
          while (total < maxBytes && position < live.size) {
            const want = Math.min(CHUNK_BYTES, maxBytes - total, live.size - position);
            const buffer = Buffer.alloc(want);
            const bytesRead = await readFileChunk(sftp, handle, buffer, want, position);
            if (bytesRead <= 0) break;
            chunks.push(bytesRead === want ? buffer : buffer.subarray(0, bytesRead));
            total += bytesRead;
            position += bytesRead;
          }
          return { bytes: Buffer.concat(chunks), stat: toStat(live) };
        } finally {
          await closeFile(sftp, handle).catch(() => undefined);
        }
      });
    },
    async list(hostId, path, sessionId, cursor) {
      hostOf(hostId);
      if (cursor !== undefined && (!/^\d{1,9}$/u.test(cursor))) throw new RemoteFileIoError('invalid-path', 'Invalid listing cursor');
      const start = cursor === undefined ? 0 : Number(cursor);
      return withSftp(hostId, sessionId, async (sftp) => {
        const stat = await lstatOptional(sftp, path);
        if (!stat) return undefined;
        requireDirectory(stat, path);
        const raw = await readdirDirectory(sftp, path);
        const page = raw.slice(start, start + FILE_LIST_MAX_ENTRIES);
        const entries = page.map((item) => ({ name: item.filename, ...toStat(item.attrs) }));
        const nextCursor = start + page.length < raw.length ? String(start + page.length) : undefined;
        return { entries, truncated: nextCursor !== undefined, nextCursor };
      });
    },
    async download(hostId, path, options, sessionId) {
      requireReadable(hostOf(hostId), path);
      return withSftp(hostId, sessionId, async (sftp, touch) => {
        const stat = await lstatOptional(sftp, path);
        if (!stat) throw new RemoteFileIoError('path-not-found', `Path not found: ${path}`);
        requireRegularFile(stat, path);
        if (options.maxBytes !== undefined && stat.size > options.maxBytes) throw new RemoteFileIoError('file-too-large', `File exceeds download budget: ${path}`);
        const handle = await openFile(sftp, path);
        try {
          const live = await fstatFile(sftp, handle);
          requireRegularFile(live, path);
          if (options.maxBytes !== undefined && live.size > options.maxBytes) throw new RemoteFileIoError('file-too-large', `File exceeds download budget: ${path}`);
          const hash = createHash('sha256');
          let position = 0, total = 0;
          while (position < live.size) {
            options.signal?.throwIfAborted();
            const want = Math.min(CHUNK_BYTES, live.size - position);
            const buffer = Buffer.alloc(want);
            const bytesRead = await readFileChunk(sftp, handle, buffer, want, position);
            if (bytesRead <= 0) throw new RemoteFileIoError('file-too-large', 'Download ended before the file was fully read');
            touch?.();
            const chunk = bytesRead === want ? buffer : buffer.subarray(0, bytesRead);
            hash.update(chunk);
            await options.sink(chunk);
            total += bytesRead;
            position += bytesRead;
          }
          return { bytes: total, sha256: hash.digest('hex'), stat: toStat(live) };
        } finally {
          await closeFile(sftp, handle).catch(() => undefined);
        }
      }, TRANSFER_ACTIVITY_TIMEOUT_MS);
    },
  };
}
