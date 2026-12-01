import { describe, expect, it, vi } from 'vitest';
import type { HostConnectionTestInput, HostView } from '@cloudhelm/contracts';
import type { RuntimeHost, RuntimeHostTestResult } from '@cloudhelm/contracts/runtime';
import { HostConnectionTester } from '../../../apps/desktop/src/main/host-connection-test.js';

const saved: HostView = { id: 'saved', label: 'Server', address: 'host.test', port: 22, username: 'ubuntu', auth: 'password',
  fingerprint: 'SHA256:old', status: 'connected', protectedPaths: [], policyRevision: 1, defaultMode: 'ai-review' };
function setup() {
  const source = { getHost: vi.fn((id: string) => ({ ...saved, id })),
    runtimeHost: vi.fn((id: string) => ({ ...saved, id, secret: 'saved-credential' })) };
  const run = vi.fn(async (_host: RuntimeHost, _jump?: RuntimeHost): Promise<RuntimeHostTestResult> => ({ status: 'success', latencyMs: 12, hostKey: 'matched' }));
  const tester = new HostConnectionTester(source, run);
  const input: HostConnectionTestInput = { host: { address: saved.address, port: saved.port }, editingHostId: 'saved' };
  return { source, run, tester, input };
}

describe('unsaved host reachability', () => {
  it('passes only routing data and never loads the saved target login', async () => {
    const { tester, run, input, source } = setup();
    expect(await tester.test(input)).toEqual({ status: 'success', latencyMs: 12, hostKey: 'matched' });
    const [host, jump] = run.mock.calls[0]!;
    expect(host).toMatchObject({ id: 'test-target', status: 'disconnected', fingerprint: saved.fingerprint });
    expect(host.secret).toBeUndefined(); expect(host.credentials?.password).toBeUndefined();
    expect(jump).toBeUndefined(); expect(source.runtimeHost).not.toHaveBeenCalled();
  });

  it('does not accept renderer-supplied target identity or trust', async () => {
    const { tester, run, input } = setup();
    const forged = { ...input.host, address: 'different.example', fingerprint: 'untrusted', secret: 'not-needed' };
    await tester.test({ ...input, host: forged });
    expect(run.mock.calls[0]![0].fingerprint).toBeUndefined();
    expect(run.mock.calls[0]![0].secret).toBeUndefined();
  });

  it('passes credentials only for the selected pinned jump or explicit proxy', async () => {
    const { tester, run, input, source } = setup();
    await tester.test({ host: { ...input.host, jumpHostId: 'jump' } });
    expect(source.runtimeHost).toHaveBeenCalledWith('jump');
    expect(run.mock.calls[0]![1]).toMatchObject({ id: 'test-jump', secret: 'saved-credential' });
    await tester.test({ host: { ...input.host, jumpHostId: 'jump', connection: { version: 1, proxy: { enabled: true, protocol: 'https', address: 'proxy.test', port: 443, username: 'proxy' } } }, proxyPassword: 'proxy-only' });
    expect(run.mock.calls[1]![1]).toBeUndefined();
    expect(run.mock.calls[1]![0].credentials).toEqual({ proxyPassword: 'proxy-only' });
  });

  it('rejects invalid ports and self-referencing jump hosts before any network call', async () => {
    const { tester, run, input } = setup();
    await expect(tester.test({ ...input, host: { ...input.host, port: 0 } })).rejects.toThrow('Invalid host settings');
    await expect(tester.test({ ...input, host: { ...input.host, jumpHostId: 'saved' } })).rejects.toThrow('direct host');
    expect(run).not.toHaveBeenCalled();
  });
});
