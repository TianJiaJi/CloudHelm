import type { SafetyGate } from '@cloudhelm/application';
import type { OperationScope, ProposedOperation } from '@cloudhelm/core';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import type { LocalFileAccess } from './local-file-access.js';

export interface RemoteFileSnapshot { content: string; bytes: number; truncated: boolean; redacted?: boolean; sha256?: string;
  mode: number; uid: number; gid: number }

export interface RemoteToolDependencies {
  hosts: RuntimeHost[];
  controlledFiles?: boolean;
  taskId?: string;
  /** Fixed refusal code for diagnostics only; never carries arguments or content. */
  refused?: (tool: string, code: string) => void;
  fileBinding?(): string;
  fileOperations?(): readonly import('@cloudhelm/contracts').OperationView[];
  localFiles: LocalFileAccess;
  /** Bounded SFTP read for the edit loop; sha256 exists only for a complete read. */
  readRemoteFile?(hostId: string, path: string, cwd: string | undefined, signal?: AbortSignal, maxBytes?: number): Promise<RemoteFileSnapshot>;
  background?(signal: AbortSignal | undefined, run: (signal: AbortSignal) => ReturnType<RemoteToolDependencies['runOperation']>): ReturnType<RemoteToolDependencies['runOperation']>;
  ensureTerminal(hostId: string, sessionId?: string): Promise<string>;
  selectElevation?: import('./privileged-access.js').PrivilegedTaskAccess['selectElevation'];
  elevationBinding?(host: RuntimeHost): string | undefined;
  withPublishPackage?(host: RuntimeHost, plan: import('@cloudhelm/contracts').PublishPackageView, signal: AbortSignal,
    run: (signal: AbortSignal) => ReturnType<RemoteToolDependencies['runOperation']>): ReturnType<RemoteToolDependencies['runOperation']>;
  requestRoot?(host: RuntimeHost, command: string, cwd: string, reason: string, signal?: AbortSignal, method?: import('@cloudhelm/core').PrivilegeMethod): Promise<unknown>;
  /** Confirmed privileged sessions for root routing (ssh sessions carry root SFTP). */
  confirmedRootSessions?(): Array<{ sessionId: string; hostId: string; method: 'ssh' | 'su'; runAs: 'root' }>;
  /** Read-only fixed exec on the login connection (identity probes; never gated). */
  probeExec?(hostId: string, command: string): Promise<{ exitCode: number; output: string }>;
  scope(host: RuntimeHost, terminalId: string, cwd?: string): OperationScope;
  runOperation(gate: SafetyGate, operation: ProposedOperation, signal: AbortSignal | undefined, hostLabel: string, onFileInspection?: import('@cloudhelm/core').ExecutionOptions['onFileInspection']): Promise<{ result?: import('@cloudhelm/core').OperationResult; readOnly?: boolean; content: Array<{ type: 'text'; text: string }>; details: unknown; structuredContent?: unknown; isError: boolean; blockCode?: string }>;
}
