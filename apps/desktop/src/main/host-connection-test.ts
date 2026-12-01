import { Value } from 'typebox/value';
import { HostDraftSchema, validateHostConnectionSettings, type HostConnectionTestInput, type HostConnectionTestResult, type HostDraft, type HostView } from '@cloudhelm/contracts';
import { runtimeSshCredentials, type RuntimeHost, type RuntimeHostTestResult } from '@cloudhelm/contracts/runtime';
import { credentialsForDraft } from './host-settings.js';

interface HostSource { getHost(id: string): HostView; runtimeHost(id: string): RuntimeHost }

/** Draft probes never save credentials, trust, or connection status. */
export class HostConnectionTester {
  private busy = false;

  constructor(private readonly source: HostSource,
    private readonly run: (host: RuntimeHost, jump?: RuntimeHost) => Promise<RuntimeHostTestResult>) {}

  async test(input: HostConnectionTestInput): Promise<HostConnectionTestResult> {
    if (this.busy) throw new Error('Operation is already in progress');
    this.busy = true;
    try {
      const { host, jump } = this.prepare(input);
      return await this.run(host, jump);
    } finally { this.busy = false; }
  }

  private prepare(input: HostConnectionTestInput): { host: RuntimeHost; jump?: RuntimeHost } {
    if (!input?.host || input.editingHostId !== undefined && typeof input.editingHostId !== 'string') throw new Error('Invalid host settings');
    const { address, port, jumpHostId } = input.host;
    const draft: HostDraft = { address, port, jumpHostId, connection: input.host.connection, label: 'SSH reachability', username: 'cloudhelm-probe', auth: 'password' };
    if (!Value.Check(HostDraftSchema, draft)) throw new Error('Invalid host settings');
    const connection: HostDraft['connection'] = draft.connection && {
      version: 1, proxy: draft.connection.proxy, timeoutMs: draft.connection.timeoutMs, algorithms: draft.connection.algorithms
    };
    // Target user identity is unnecessary for reachability; only routing options are relevant.
    validateHostConnectionSettings({ auth: 'password', connection });
    const previous = input.editingHostId ? this.source.getHost(input.editingHostId) : undefined;
    if (previous?.archived) throw new Error('Invalid host settings');
    const sameEndpoint = previous?.address === draft.address && previous.port === draft.port;
    const proxyPassword = connection?.proxy?.enabled ? credentialsForDraft(draft, previous,
      previous && connection.proxy.username ? runtimeSshCredentials(this.source.runtimeHost(previous.id)) : {},
      input.proxyPassword !== undefined ? { proxyPassword: input.proxyPassword } : {}).proxyPassword : undefined;
    const host: RuntimeHost = { id: 'test-target', label: draft.label, address: draft.address, port: draft.port,
      username: 'cloudhelm-probe', auth: 'password', connection, fingerprint: sameEndpoint ? previous.fingerprint : undefined,
      credentials: { proxyPassword }, status: 'disconnected', protectedPaths: [], policyRevision: 1, defaultMode: 'ask' };
    if (!draft.jumpHostId || connection?.proxy?.enabled) return { host };
    const savedJump = this.source.getHost(draft.jumpHostId);
    if (savedJump.archived || savedJump.jumpHostId || savedJump.id === previous?.id) throw new Error('Choose an active direct host as the jump host');
    const jump = savedJump.fingerprint ? this.source.runtimeHost(savedJump.id) : savedJump;
    return { host, jump: { ...jump, id: 'test-jump' } };
  }
}
