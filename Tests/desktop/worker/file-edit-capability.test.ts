import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { SafetyGate } from '@cloudhelm/application';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import type { FileInspection, ProposedOperation } from '@cloudhelm/core';
import { createRemoteTools } from '../../../apps/desktop/src/worker/remote-tools.js';
import { createFileTool } from '../../../apps/desktop/src/worker/file-tool.js';
import { operationToolResult } from '../../../apps/desktop/src/worker/operation-feedback.js';
import type { RemoteFileIo } from '../../../apps/desktop/src/worker/remote-file-io.js';
import { LocalFileAccess } from '../../../apps/desktop/src/worker/local-file-access.js';
import { executionGuidelines } from '../../../apps/desktop/src/worker/agent-prompt.js';
import type { RemoteToolDependencies } from '../../../apps/desktop/src/worker/remote-tool-dependencies.js';

const SOURCE_SHA = createHash('sha256').update('port=80\n').digest('hex');

function fixture() {
  const readRemoteFile = vi.fn(async () => ({ content: 'port=80\n', bytes: 8, truncated: false,
    sha256: 'a'.repeat(64), mode: 0o600, uid: 1, gid: 1 }));
  const ensureTerminal = vi.fn(async () => 'terminal'), runOperation = vi.fn();
  const tools = createRemoteTools({ hosts: [{ id: 'host', label: 'fixture', username: 'user' } as RuntimeHost],
    localFiles: new LocalFileAccess([]), readRemoteFile, ensureTerminal, runOperation,
    scope: () => ({ taskId: 'task', hostId: 'host', cwd: '/', runAs: 'user', terminalId: 'terminal', terminalGeneration: 1,
      policyRevision: 1, allowedWorkingRoots: [], protectedPaths: [], goal: 'inspect' }) } as unknown as RemoteToolDependencies, {} as SafetyGate);
  return { tools, readRemoteFile, ensureTerminal, runOperation };
}

it('removed the retired whole-file tools from the registry entirely', () => {
  const f = fixture();
  for (const name of ['edit_remote_file', 'run_remote', 'write_remote_file', 'publish_remote_file', 'delete_remote_file'])
    expect(f.tools.find((tool) => tool.name === name)).toBeUndefined();
});

it('routes a whole-file overwrite through the inspected transaction before any write', async () => {
  const f = fixture(), dispatched: ProposedOperation[] = [];
  f.runOperation.mockImplementation(async (_gate: SafetyGate, operation: ProposedOperation, _signal: undefined,
    _label: string, onFileInspection?: (value: FileInspection) => void) => {
    dispatched.push(structuredClone(operation));
    if (operation.kind === 'inspect-file') onFileInspection?.({ version: 2, path: '/srv/config', content: 'port=80\n',
      sha256: SOURCE_SHA, metadataDigest: 'm'.repeat(64), attributeDigest: 'a'.repeat(64), executionUid: 0,
      uid: 0, gid: 0, mode: 0o600, size: 8, commitSupported: true, limitation: 'none' });
    return operationToolResult({ operationId: operation.id, status: 'succeeded', exitCode: 0, stdoutTail: 'ok' }, 'fixture', true);
  });
  const io = { stat: async () => ({ kind: 'file', size: 8, mode: 0o600, uid: 0, gid: 0, mtimeMs: 0 }) } as unknown as RemoteFileIo;
  const file = createFileTool({ hosts: [{ id: 'host', label: 'fixture', username: 'user' } as RuntimeHost],
    localFiles: new LocalFileAccess([]), ensureTerminal: f.ensureTerminal, runOperation: f.runOperation,
    scope: () => ({ taskId: 'task', hostId: 'host', cwd: '/', runAs: 'user', terminalId: 'terminal', terminalGeneration: 1,
      policyRevision: 1, allowedWorkingRoots: [], protectedPaths: [], goal: 'inspect' }) } as unknown as RemoteToolDependencies,
    {} as SafetyGate, { io });
  const reply = await file.execute('write', { action: 'write', hostId: 'host', path: '/srv/config',
    content: 'port=90\n', conflict: 'overwrite' } as never);
  expect(dispatched.map((operation) => operation.kind)).toEqual(['inspect-file', 'write-file']);
  expect(dispatched[1]).toMatchObject({ kind: 'write-file', path: '/srv/config', expectedSha256: SOURCE_SHA,
    fileEdit: { action: 'apply' } });
  expect(reply.isError ?? false).toBe(false);
});

it('does not instruct the model to bypass the SFTP metadata refusal with sudo install', () => {
  expect(executionGuidelines).not.toContain('sudo install');
  expect(executionGuidelines).not.toContain('write_remote_file privately backs up');
  expect(executionGuidelines).toContain('prepare_remote_edit');
});
