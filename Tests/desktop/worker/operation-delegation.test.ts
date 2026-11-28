import { expect, it } from 'vitest';
import type { SafetyGate, TerminalManager } from '@cloudhelm/application';
import type { OperationExecutor, ProposedOperation } from '@cloudhelm/core';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { createRemoteTools } from '../../../apps/desktop/src/worker/remote-tools.js';
import { createFileTool } from '../../../apps/desktop/src/worker/file-tool.js';
import { createShellTool } from '../../../apps/desktop/src/worker/shell-tool.js';
import { ShellRuntime } from '../../../apps/desktop/src/worker/shell-runtime.js';
import type { RemoteFileIo } from '../../../apps/desktop/src/worker/remote-file-io.js';
import { operationToolResult } from '../../../apps/desktop/src/worker/operation-feedback.js';
import type { RemoteToolDependencies } from '../../../apps/desktop/src/worker/remote-tool-dependencies.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const host: RuntimeHost = { id: 'host', label: 'fixture', address: '192.0.2.1', port: 22, username: 'user',
  auth: 'agent', status: 'connected', defaultMode: 'permissive', protectedPaths: [], policyRevision: 1 };

function baseDeps(runOperation: RemoteToolDependencies['runOperation']) {
  return {
    hosts: [host],
    localFiles: { hasScopes: true, read: async () => ({ data: Buffer.from('payload'), scope: { path: 'C:\\selected' } }) },
    ensureTerminal: async () => 'terminal-1',
    scope: (_host: RuntimeHost, terminalId: string, cwd?: string) => ({ taskId: 'task', hostId: 'host', cwd: cwd ?? '/',
      runAs: 'user', loginAs: 'user', terminalId, terminalGeneration: 1, policyRevision: 1,
      allowedWorkingRoots: [], protectedPaths: [], goal: '委派打点' }),
    runOperation
  } as unknown as RemoteToolDependencies;
}

it('mints one delegation per shell exec call and traces it back to the model tool call', async () => {
  const dispatched: ProposedOperation[] = [];
  const terminal = {
    currentGeneration: () => 1,
    pendingOperation: () => undefined,
    isAgentOwner: () => true,
    subscribeData: () => () => {},
    subscribeAuthentication: () => () => {}
  } as unknown as TerminalManager;
  const runtime = new ShellRuntime({ taskId: 'task', hosts: [host], terminal,
    executor: {} as OperationExecutor, background: undefined as never,
    ensureTerminal: async () => 'terminal-1',
    scope: (_host: RuntimeHost, terminalId: string, cwd?: string) => ({ taskId: 'task', hostId: 'host', cwd: cwd ?? '/',
      runAs: 'user', loginAs: 'user', terminalId, terminalGeneration: 1, policyRevision: 1,
      allowedWorkingRoots: [], protectedPaths: [], goal: '委派打点' }),
    runOperation: async (_gate: SafetyGate, operation: ProposedOperation) => {
      dispatched.push(structuredClone(operation));
      return operationToolResult({ operationId: operation.id, status: 'succeeded', exitCode: 0, stdoutTail: 'ok' }, 'fixture', true);
    },
    createGate: () => ({}) as SafetyGate, operations: () => [], assertActive: () => {} });
  const tool = createShellTool({ runtime, gate: () => ({}) as SafetyGate });
  await tool.execute('call-one', { action: 'exec', hostId: 'host', command: 'echo one' });
  await tool.execute('call-two', { action: 'exec', hostId: 'host', command: 'echo two' });
  expect(dispatched.map((operation) => operation.kind === 'command' ? operation.command : operation.kind))
    .toEqual(['echo one', 'echo two']);
  const [first, second] = dispatched as Array<Extract<ProposedOperation, { kind: 'command' }>>;
  expect(first!.toolCallId).toBe('call-one');
  expect(second!.toolCallId).toBe('call-two');
  expect(first!.delegationId).toMatch(UUID);
  expect(second!.delegationId).toMatch(UUID);
  expect(first!.delegationId).not.toBe(second!.delegationId);
});

it('stamps the structural file operations with their own delegations and tool call ids', async () => {
  const dispatched: ProposedOperation[] = [];
  const deps = baseDeps(async (_gate: SafetyGate, operation: ProposedOperation) => {
    dispatched.push(structuredClone(operation));
    return operationToolResult({ operationId: operation.id, status: 'succeeded', exitCode: 0, stdoutTail: 'ok' }, 'fixture', true);
  });
  const io = {
    stat: async (_hostId: string, target: string) => target === '/srv/a'
      ? { kind: 'file', size: 3, mode: 0o644, uid: 0, gid: 0, mtimeMs: 1 } : null
  } as unknown as RemoteFileIo;
  const file = createFileTool(deps, {} as SafetyGate, { io });
  await file.execute('write-call', { action: 'write', hostId: 'host', path: '/srv/b', content: 'text' });
  await file.execute('delete-call', { action: 'delete', hostId: 'host', path: '/srv/a' });
  const upload = createRemoteTools(deps, {} as SafetyGate).find((item) => item.name === 'upload_selected_file')!;
  await upload.execute('upload-call', { hostId: 'host', localPath: 'C:\\selected\\a.bin', remotePath: '/srv/a.bin' } as never);
  const [write, remove, uploadOp] = dispatched;
  expect(write).toMatchObject({ kind: 'write-file', path: '/srv/b', toolCallId: 'write-call' });
  expect(remove).toMatchObject({ kind: 'delete-path', path: '/srv/a', toolCallId: 'delete-call' });
  expect(uploadOp).toMatchObject({ kind: 'upload', remotePath: '/srv/a.bin', toolCallId: 'upload-call' });
  for (const operation of dispatched) {
    expect(operation.delegationId).toMatch(UUID);
  }
  expect(new Set(dispatched.map((operation) => operation.delegationId)).size).toBe(3);
});
