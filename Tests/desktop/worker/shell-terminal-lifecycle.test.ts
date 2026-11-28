import { expect, it } from 'vitest';
import { TerminalManager, type SafetyGate } from '@cloudhelm/application';
import { operationFingerprint, type AcquireResult, type DestroyResult, type ExecDone,
  type OperationExecutor, type RawTerminal, type ShellError } from '@cloudhelm/core';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { ShellRuntime } from '../../../apps/desktop/src/worker/shell-runtime.js';
import { createShellTool } from '../../../apps/desktop/src/worker/shell-tool.js';
import { operationToolResult } from '../../../apps/desktop/src/worker/operation-feedback.js';

const host: RuntimeHost = { id: 'host', label: 'fixture', address: '192.0.2.1', port: 22, username: 'user',
  auth: 'agent', status: 'connected', defaultMode: 'permissive', protectedPaths: [], policyRevision: 1 };

class StatefulShell implements RawTerminal {
  private readonly env = new Map<string, string>();
  private data: (chunk: string) => void = () => {};
  private exited: (code: number | undefined) => void = () => {};
  private whenClosed: () => void = () => {};
  wasClosed = false;

  onData(listener: (chunk: string) => void): void { this.data = listener; }
  onExit(listener: (code: number | undefined) => void): void { this.exited = listener; }
  onClose(listener: () => void): void { this.whenClosed = listener; }
  write(): void {}
  resize(): void {}
  close(): void { this.wasClosed = true; this.whenClosed(); }

  async execute(command: string): Promise<void> {
    const text = command.trim();
    const assignment = /^export ([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(text);
    if (assignment) { this.env.set(assignment[1]!, assignment[2]!); this.exited(0); return; }
    const echo = /^echo (.*)$/u.exec(text);
    const expansion = (echo?.[1] ?? '').replace(/\$([A-Za-z_][A-Za-z0-9_]*)/gu,
      (_match, name: string) => this.env.get(name) ?? '');
    this.data(`${expansion}\r\n`);
    this.exited(echo ? 0 : 127);
  }
}

function makeShellTool() {
  const terminal = new TerminalManager({ data() {}, state() {} });
  const channels: StatefulShell[] = [];
  const runtime = new ShellRuntime({
    taskId: 'task', hosts: [host], terminal,
    executor: {} as OperationExecutor, background: undefined as never,
    ensureTerminal: (hostId: string) => {
      const channel = new StatefulShell();
      channels.push(channel);
      return Promise.resolve(terminal.open(hostId, channel, 'task'));
    },
    scope: (_host: RuntimeHost, terminalId: string, cwd?: string) => ({ taskId: 'task', hostId: 'host',
      cwd: cwd ?? '/', runAs: 'user', loginAs: 'user', terminalId,
      terminalGeneration: terminal.currentGeneration(terminalId), policyRevision: 1,
      allowedWorkingRoots: [], protectedPaths: [], goal: '终端生命周期回归' }),
    runOperation: async (_gate, operation, signal) => {
      const result = await terminal.execute(operation, operationFingerprint(operation), signal);
      return operationToolResult(result, 'fixture', true);
    },
    createGate: () => ({}) as SafetyGate, operations: () => [], assertActive: () => {} });
  return { terminal, channels, tool: createShellTool({ runtime, gate: () => ({}) as SafetyGate }) };
}

type ShellTool = ReturnType<typeof createShellTool>;
async function run<T>(tool: ShellTool, id: string, params: Parameters<ShellTool['execute']>[1]): Promise<T> {
  return (await tool.execute(id, params)).structuredContent as T;
}

it('acquires a managed terminal whose session state persists across exec steps and dies with destroy', async () => {
  const { terminal, channels, tool } = makeShellTool();
  const acquired = await run<AcquireResult>(tool, 'call-acquire', { action: 'acquire', hostId: 'host' });
  expect(acquired.status).toBe('acquired'); expect(acquired.reused).toBe(false);
  const terminalId = acquired.terminalId;

  const held = await run<AcquireResult>(tool, 'call-reacquire', { action: 'acquire', hostId: 'host' });
  expect(held.terminalId).toBe(terminalId); expect(held.reused).toBe(true);

  const set = await run<ExecDone>(tool, 'call-set', { action: 'exec', terminalId, command: 'export MARK=42' });
  expect(set.status).toBe('done'); expect(set.exitCode).toBe(0);

  const echo = await run<ExecDone>(tool, 'call-echo', { action: 'exec', terminalId, command: 'echo $MARK' });
  expect(echo.status).toBe('done'); expect(echo.exitCode).toBe(0);
  expect(echo.outputTail).toContain('42');

  const destroyed = await run<DestroyResult>(tool, 'call-destroy', { action: 'destroy', terminalId });
  expect(destroyed.status).toBe('destroyed'); expect(destroyed.terminalId).toBe(terminalId);
  expect(channels[0]!.wasClosed).toBe(true); expect(terminal.currentGeneration(terminalId)).toBe(-1);

  const gone = await run<ShellError>(tool, 'call-after-destroy', { action: 'exec', terminalId, command: 'echo $MARK' });
  expect(gone.status).toBe('failed'); expect(gone.code).toBe('terminal-gone');
  expect(gone.message).toContain('acquire');

  const reborn = await run<AcquireResult>(tool, 'call-reacquire-after-destroy', { action: 'acquire', hostId: 'host' });
  expect(reborn.status).toBe('acquired'); expect(reborn.reused).toBe(false);
  expect(reborn.terminalId).not.toBe(terminalId);

  const fresh = await run<ExecDone>(tool, 'call-fresh', { action: 'exec', terminalId: reborn.terminalId, command: 'echo $MARK' });
  expect(fresh.status).toBe('done'); expect(fresh.outputTail).not.toContain('42');
});

it('runs a stateless one-shot exec without acquire and a later acquire adopts the same terminal', async () => {
  const { tool } = makeShellTool();
  const oneShot = await run<ExecDone>(tool, 'call-one-shot', { action: 'exec', hostId: 'host', command: 'echo hi' });
  expect(oneShot.status).toBe('done'); expect(oneShot.exitCode).toBe(0);
  expect(oneShot.outputTail).toContain('hi'); expect(oneShot.terminalId).toBeTypeOf('string');

  const acquired = await run<AcquireResult>(tool, 'call-acquire', { action: 'acquire', hostId: 'host' });
  expect(acquired.status).toBe('acquired'); expect(acquired.reused).toBe(true);
  expect(acquired.terminalId).toBe(oneShot.terminalId);
});
