import { expect, it, vi } from 'vitest';
import type { SafetyGate } from '@cloudhelm/application';
import { assertStrictToolArguments, toPiTool } from '../../../packages/adapters/src/pi-tool-validation.js';
import { createRemoteTools } from '../../../apps/desktop/src/worker/remote-tools.js';
import { createFileTool } from '../../../apps/desktop/src/worker/file-tool.js';
import { LocalFileAccess } from '../../../apps/desktop/src/worker/local-file-access.js';
import type { RemoteFileIo } from '../../../apps/desktop/src/worker/remote-file-io.js';
import type { RemoteToolDependencies } from '../../../apps/desktop/src/worker/remote-tool-dependencies.js';

function fixture() {
  const dispatch = vi.fn(() => { throw new Error('No allocation/dispatch expected'); });
  const deps = { hosts: [{ id: 'host', protectedPaths: ['/srv/private'] }], localFiles: new LocalFileAccess([]),
    ensureTerminal: dispatch, scope: dispatch, runOperation: dispatch } as unknown as RemoteToolDependencies;
  return { dispatch, deps, tools: createRemoteTools(deps, {} as SafetyGate) };
}

it('publishes closed parameter objects and refuses unsupported fields before execution', async () => {
  const f = fixture();
  for (const tool of f.tools) expect(tool.parameters).toMatchObject({ additionalProperties: false });
  const tool = f.tools.find((item) => item.name === 'upload_selected_file')!;
  const args = { hostId: 'host', localPath: 'C:\\selected\\a.bin', remotePath: '/srv/a.bin' };
  expect(() => assertStrictToolArguments(tool.parameters, args)).not.toThrow();
  for (const field of ['privilege', 'sudo', 'preserveSpecialMode', 'unknownFlag']) {
    const piTool = toPiTool(tool);
    await expect(piTool.execute('call', { ...args, [field]: 'root' }, new AbortController().signal,
      undefined, {} as never)).rejects.toThrow('未执行');
  }
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('accepts explicit file privilege but keeps preparation and commit authority closed', () => {
  const f = fixture(), tool = f.tools.find((item) => item.name === 'prepare_remote_edit')!;
  const args = { hostId: 'host', path: '/srv/config', expectedSha256: 'a'.repeat(64), oldText: '80', newText: '90' };
  expect(() => assertStrictToolArguments(tool.parameters, args)).not.toThrow();
  for (const privilege of ['current', 'root']) expect(() => assertStrictToolArguments(tool.parameters, { ...args, privilege })).not.toThrow();
  expect(() => assertStrictToolArguments(tool.parameters, { ...args, privilege: 'wheel' })).toThrow();
  for (const field of ['sessionId', 'sudo', 'editId', 'approved'])
    expect(() => assertStrictToolArguments(tool.parameters, { ...args, [field]: 'root' })).toThrow();
  const commit = f.tools.find((item) => item.name === 'apply_remote_edit')!;
  const token = { editId: '11111111-1111-4111-8111-111111111111' };
  expect(() => assertStrictToolArguments(commit.parameters, token)).not.toThrow();
  for (const field of ['hostId', 'path', 'privilege', 'content', 'metadataDigest', 'approved'])
    expect(() => assertStrictToolArguments(commit.parameters, { ...token, [field]: 'forged' })).toThrow();
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('rejects identity conflicts and protected file targets before allocating a terminal', async () => {
  const f = fixture();
  const command = f.tools.find((item) => item.name === 'manage_service')!;
  expect(await command.execute('command', { hostId: 'host', unit: 'nginx.service', action: 'inspect',
    privilege: 'root', sessionId: 'legacy' } as never))
    .toMatchObject({ isError: true, details: { code: 'conflicting-identity' } });
  const file = createFileTool(f.deps, {} as SafetyGate, { io: {} as unknown as RemoteFileIo });
  expect(await file.execute('read-call', { action: 'read', hostId: 'host', path: '/srv/private/a' } as never))
    .toMatchObject({ isError: true, details: { status: 'permission-denied', reason: 'protected-resource' } });
  expect(f.dispatch).not.toHaveBeenCalled();
});
