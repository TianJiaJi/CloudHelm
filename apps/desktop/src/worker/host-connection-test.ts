import { HostKeyError, SshTransport, type SshLoginPrompt } from '@cloudhelm/adapters';
import type { HostTestFailure } from '@cloudhelm/contracts';
import { runtimeSshCredentials } from '@cloudhelm/contracts/runtime';
import type { RuntimeHost, RuntimeHostTestResult } from '@cloudhelm/contracts/runtime';

function failureCode(error: unknown): HostTestFailure {
  const message = error instanceof Error ? error.message : '';
  if (/SSH Agent/iu.test(message)) return 'agent';
  if (/SSH password is required|Private key path is required/iu.test(message)) return 'credentials';
  if (/ENOENT|EACCES|EISDIR|EPERM/iu.test(message)) return 'key-file';
  if (/authentication|privateKey|private key|Encrypted private|passphrase/iu.test(message)) return 'auth';
  if (/timed out|timeout|ETIMEDOUT/iu.test(message)) return 'timeout';
  if (/ECONN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|forward|connect|handshake|proxy/iu.test(message)) return 'network';
  return 'unknown';
}

/** Authenticate only an already-trusted jump server; the target is always handshake-only. */
export async function testHostConnection(host: RuntimeHost, jump?: RuntimeHost,
  createTransport: () => Pick<SshTransport, 'connect' | 'probe' | 'close'> = () => new SshTransport(),
  signal: AbortSignal = AbortSignal.timeout(45_000)): Promise<RuntimeHostTestResult> {
  const ssh = createTransport();
  const started = Date.now();
  let stage: 'host' | 'jump' = jump ? 'jump' : 'host';
  let interactive = false;
  const challenge = async (prompt: SshLoginPrompt) => { interactive ||= (prompt.attempt ?? 1) === 1; return null; };
  if (host.connection?.proxy?.enabled) { jump = undefined; stage = 'host'; }
  const credentials = runtimeSshCredentials;
  try {
    if (jump) {
      if (!jump.fingerprint) return { status: 'jump-not-trusted', changed: false };
      await ssh.connect(jump, credentials(jump), undefined, challenge, signal, { onDemandAuthentication: true });
    }
    stage = 'host';
    const hostKey = await ssh.probe(host, credentials(host).proxyPassword, jump?.id, signal);
    return { status: 'success', latencyMs: Date.now() - started, hostKey };
  } catch (error) {
    if (stage === 'jump' && error instanceof HostKeyError) return { status: 'jump-not-trusted', changed: !!error.expected };
    return { status: 'failed', stage, code: interactive ? 'interactive' : failureCode(error) };
  } finally { ssh.close(); }
}
