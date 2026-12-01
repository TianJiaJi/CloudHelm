import { generateKeyPairSync } from 'node:crypto';
import { Server } from 'ssh2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HostKeyError, SshTransport } from '@cloudhelm/adapters';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import { testHostConnection } from '../../../apps/desktop/src/worker/host-connection-test.js';

const host: RuntimeHost = { id: 'test', label: 'Fixture', address: '127.0.0.1', port: 22, username: 'fixture', auth: 'password',
  secret: 'synthetic-password', status: 'disconnected', protectedPaths: [], defaultMode: 'ai-review', policyRevision: 1 };

describe('isolated SSH test cleanup and reporting', () => {
  it('does not authenticate the target or connect via an untrusted jump server', async () => {
    const ssh = { connect: vi.fn(), probe: vi.fn(async () => 'unknown' as const), close: vi.fn() };
    expect(await testHostConnection(host, { ...host, id: 'jump' }, () => ssh)).toEqual({ status: 'jump-not-trusted', changed: false });
    expect(ssh.close).toHaveBeenCalledOnce();
    expect(ssh.connect).not.toHaveBeenCalled();
    expect(ssh.probe).not.toHaveBeenCalled();
  });

  it('does not forward through a jump whose key changed', async () => {
    const ssh = { connect: vi.fn(async () => { throw new HostKeyError('SHA256:new', 'SHA256:old'); }), probe: vi.fn(), close: vi.fn() };
    expect(await testHostConnection(host, { ...host, id: 'jump', fingerprint: 'SHA256:old' }, () => ssh)).toEqual({ status: 'jump-not-trusted', changed: true });
    expect(ssh.probe).not.toHaveBeenCalled();
    expect(ssh.close).toHaveBeenCalledOnce();
  });
});

describe('connection test against a real local SSH handshake', () => {
  let server: Server;
  let fixture: RuntimeHost;
  let sessions = 0;
  let authentications = 0;
  beforeAll(async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'pkcs1', format: 'pem' } });
    server = new Server({ hostKeys: [privateKey] }, (client) => {
      client.on('error', () => {});
      client.on('authentication', (context) => {
        authentications += 1;
        if (context.method === 'password' && context.username === host.username && context.password === host.secret) context.accept();
        else context.reject(['password']);
      });
      client.on('session', (_accept, reject) => { sessions += 1; reject(); });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected local server port');
    fixture = { ...host, port: address.port };
  });
  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  it('probes an unknown and changed key without authenticating or opening a shell', async () => {
    expect(await testHostConnection(fixture)).toMatchObject({ status: 'success', hostKey: 'unknown' });
    expect(await testHostConnection({ ...fixture, fingerprint: 'SHA256:stale' })).toMatchObject({ status: 'success', hostKey: 'changed' });
    expect(authentications).toBe(0); expect(sessions).toBe(0);
    const existing = new SshTransport();
    try {
      await expect(existing.connect(fixture, { password: fixture.secret })).rejects.toBeInstanceOf(HostKeyError);
      expect(authentications).toBe(0);
    } finally { existing.close(); }
  });
});
