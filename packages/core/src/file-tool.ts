/** File tool contract (spec v1.3 §4): seven actions over the audited SFTP
 * channel. Dispatched changes (write/upload/delete/mkdir/overwrite) always
 * travel through SafetyGate-reviewed operations; fact receipts settle every
 * outcome that never reaches the gate (reads, listings, conflicts, skips). */

export type FileIdentity = 'login' | 'root';

export type FileAction = 'read' | 'write' | 'upload' | 'download' | 'delete' | 'ls' | 'mkdir';

export const FILE_ACTIONS: readonly FileAction[] = [
  'read',
  'write',
  'upload',
  'download',
  'delete',
  'ls',
  'mkdir',
];

/** Conflict strategy when the remote target already exists (spec v1.3 §4.2). */
export type FileConflictStrategy = 'error' | 'skip' | 'rename' | 'overwrite';

export const FILE_CONFLICT_STRATEGIES: readonly FileConflictStrategy[] = [
  'error',
  'skip',
  'rename',
  'overwrite',
];

/** Adjudicated constants; single source for every layer. */
export const FILE_TOOL_MAX_BYTES = 1_048_576;
export const FILE_READ_DEFAULT_BYTES = 131_072;
/** Listing page size; listings paginate via nextCursor instead of truncating. */
export const FILE_LIST_MAX_ENTRIES = 500;
export const FILE_RENAME_SUFFIX_LIMIT = 50;

/** Neutral fact note for reads whose content was redacted by policy. */
export const FILE_REDACTED_NOTE =
  '部分内容命中敏感信息脱敏规则，已按策略替换。如需原文，请提示用户在客户端查看，或改用经审核的版本化编辑流程。';

export interface RemoteFileStat {
  kind: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  mode: number;
  uid: number;
  gid: number;
  mtimeMs: number;
}

export interface RemoteFileEntry extends RemoteFileStat {
  name: string;
}

/** Fact receipts (spec v1.3 §4.4): locally settled outcomes, no operation
 * record exists for them — the action hook is their audit trail. Dispatched
 * operations instead return the full operation feedback verbatim. */

export interface FileReadReceipt {
  status: 'read';
  path: string;
  offset: number;
  bytes: number;
  totalBytes: number;
  truncated: boolean;
  redacted: boolean;
  binary: false;
  sha256?: string;
}

export interface FileBinaryReceipt {
  status: 'binary';
  path: string;
  totalBytes: number;
  sha256?: string;
}

export interface FileListReceipt {
  status: 'listed';
  path: string;
  entries: RemoteFileEntry[];
  truncated: boolean;
  /** Opaque cursor for the next page; absent when the listing is complete. */
  nextCursor?: string;
}

export interface FileDownloadedReceipt {
  status: 'downloaded';
  remotePath: string;
  localPath: string;
  bytes: number;
  sha256: string;
}

export interface FileSkippedReceipt {
  status: 'skipped';
  path: string;
  strategy: 'skip';
}

export interface FileConflictReceipt {
  status: 'conflict';
  path: string;
  strategy: 'error';
}

export interface FileMissingReceipt {
  status: 'path-not-found';
  path: string;
}

export interface FileNotRegularReceipt {
  status: 'not-a-regular-file';
  path: string;
}

export interface FileNotDirectoryReceipt {
  status: 'not-a-directory';
  path: string;
}

export interface FileTooLargeReceipt {
  status: 'file-too-large';
  path: string;
  bytes: number;
  maxBytes: number;
}

export interface FilePermissionDeniedReceipt {
  status: 'permission-denied';
  path: string;
  reason: string;
}

export interface FileUnavailableReceipt {
  status: 'unavailable';
  path?: string;
  reason: string;
}

export type FileFactReceipt =
  | FileReadReceipt
  | FileBinaryReceipt
  | FileListReceipt
  | FileDownloadedReceipt
  | FileSkippedReceipt
  | FileConflictReceipt
  | FileMissingReceipt
  | FileNotRegularReceipt
  | FileNotDirectoryReceipt
  | FileTooLargeReceipt
  | FilePermissionDeniedReceipt
  | FileUnavailableReceipt;
