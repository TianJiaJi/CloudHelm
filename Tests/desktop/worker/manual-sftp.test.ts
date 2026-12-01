import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Server, utils } from 'ssh2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostKeyError, SshTransport, type SshHost } from '@cloudhelm/adapters';
import { prepareManualSftp, uploadManualSftp } from '../../../apps/desktop/src/worker/manual-sftp.js';
import { openLocalUploadSource, streamSftpUpload } from '../../../apps/desktop/src/worker/sftp-streaming-upload.js';

const status = utils.sftp.STATUS_CODE;
const mode = utils.sftp.OPEN_MODE;
const files = new Map<string, Buffer>();
const attrs = (mode: number, size = 0) => ({ mode, size, uid: 1000, gid: 1000, atime: 0, mtime: 0 });
let denyWrite = false;
const ssh = new SshTransport();
let server: Server;
let host: SshHost;
let local: string;
const credentials = { password: 'loopback-fixture' };

beforeAll(async () => {
  local = await mkdtemp(path.join(tmpdir(), 'cloudhelm-sftp-'));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  server = new Server({ hostKeys: [privateKey] }, (client) => {
    client.on('error', () => undefined);
    client.on('authentication', (request) => {
      if (request.method === 'password' && request.username === 'fixture' && request.password === credentials.password) request.accept();
      else request.reject(['password']);
    });
    client.on('session', (accept) => accept().on('sftp', (ready) => {
      const channel = ready();
      channel.on('REALPATH', (id) => channel.name(id, [{ filename: '/upload', longname: '/upload', attrs: attrs(0o40700) }]));
      channel.on('LSTAT', (id, file) => {
        const bytes = files.get(file);
        if (file === '/upload') channel.attrs(id, attrs(0o40700));
        else if (bytes) channel.attrs(id, attrs(0o100600, bytes.length));
        else channel.status(id, status.NO_SUCH_FILE);
      });
      channel.on('OPEN', (id, file, flags) => {
        if (!file.startsWith('/upload/.cloudhelm-upload-') || files.has(file) || !(flags & mode.EXCL)) { channel.status(id, status.FAILURE); return; }
        files.set(file, Buffer.alloc(0)); channel.handle(id, Buffer.from(file));
      });
      channel.on('WRITE', (id, handle, offset, data) => {
        const file = handle.toString();
        const previous = files.get(file);
        if (denyWrite || !previous || offset !== previous.length) { channel.status(id, status.FAILURE); return; }
        files.set(file, Buffer.concat([previous, data])); channel.status(id, status.OK);
      });
      channel.on('CLOSE', (id) => channel.status(id, status.OK));
      channel.on('REMOVE', (id, file) => { files.delete(file); channel.status(id, status.OK); });
      channel.on('RENAME', (id, old, next) => {
        if (files.has(next) || !files.has(old)) { channel.status(id, status.FAILURE); return; }
        files.set(next, files.get(old)!); files.delete(old); channel.status(id, status.OK);
      });
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback address');
  host = { id: 'fixture', label: 'fixture', address: '127.0.0.1', port: address.port, auth: 'password', username: 'fixture' };
  try { await ssh.connect(host, credentials); } catch (error) {
    if (!(error instanceof HostKeyError)) throw error;
    host.fingerprint = error.fingerprint;
  }
  await ssh.connect(host, credentials);
});

afterAll(async () => {
  ssh.close();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (local) await rm(local, { recursive: true, force: true });
});

describe('manual SFTP over a real loopback SSH connection', () => {
  it('streams binary bytes and empty files; never replaces existing files', async () => {
    const input = path.join(local, 'sample.bin'), empty = path.join(local, 'empty.txt');
    const bytes = randomBytes(320_000);
    await writeFile(input, bytes); await writeFile(empty, '');
    const target = await prepareManualSftp(ssh, host.id, host.username, '.');
    expect(target.directory).toBe('/upload');
    expect(await uploadManualSftp(ssh, target, [input, empty])).toMatchObject({ status: 'finished', stopped: false,
      files: [{ name: 'sample.bin', status: 'uploaded' }, { name: 'empty.txt', status: 'uploaded' }] });
    expect(files.get('/upload/sample.bin')?.equals(bytes)).toBe(true);
    expect(files.get('/upload/empty.txt')?.length).toBe(0);
    await writeFile(input, 'should not overwrite');
    expect(await uploadManualSftp(ssh, target, [input])).toMatchObject({ files: [{ name: 'sample.bin', status: 'exists' }] });
    expect(files.get('/upload/sample.bin')?.equals(bytes)).toBe(true);
  });

  it('cleans failed staging, leaves the final name untouched, and never retries another file', async () => {
    const failing = path.join(local, 'will-fail.txt'), later = path.join(local, 'later.txt');
    await writeFile(failing, 'fixture'); await writeFile(later, 'next');
    const target = await prepareManualSftp(ssh, host.id, host.username, '.');
    denyWrite = true;
    try {
      expect(await uploadManualSftp(ssh, target, [failing, later])).toMatchObject({ stopped: true, files: [{ name: 'will-fail.txt', status: 'unconfirmed' }] });
      expect(files.has('/upload/will-fail.txt')).toBe(false);
      expect(files.has('/upload/later.txt')).toBe(false);
      expect([...files.keys()].some((entry) => entry.includes('.cloudhelm-upload-'))).toBe(false);
    } finally { denyWrite = false; }
  });

  it('rejects an upload authorized for a previous SSH connection', async () => {
    const target = await prepareManualSftp(ssh, host.id, host.username, '.');
    await ssh.connect(host, credentials);
    await expect(uploadManualSftp(ssh, target, [path.join(local, 'unread.txt')])).rejects.toThrow('连接或登录账户已变化');
  });

  it('uploads batches beyond the retired 16-file ceiling', async () => {
    const paths: string[] = [];
    for (let index = 0; index < 20; index++) {
      const source = path.join(local, `batch-${index}.txt`);
      await writeFile(source, `batch file ${index}`);
      paths.push(source);
    }
    const target = await prepareManualSftp(ssh, host.id, host.username, '.');
    const upload = await uploadManualSftp(ssh, target, paths);
    if (upload.status !== 'finished') throw new Error('Expected a finished batch upload');
    expect(upload.stopped).toBe(false);
    expect(upload.files).toHaveLength(20);
    expect(upload.files.every((file) => file.status === 'uploaded')).toBe(true);
    expect(files.get('/upload/batch-19.txt')?.toString()).toBe('batch file 19');
  });

  it('accepts local sources larger than the retired 1GiB ceiling (sparse identity check)', async () => {
    const sparse = path.join(local, 'sparse-giant.bin');
    const handle = await open(sparse, 'w');
    try { await handle.truncate(1024 ** 3 + 1024); } finally { await handle.close(); }
    const source = await openLocalUploadSource(sparse);
    expect(source.size).toBeGreaterThan(1024 ** 3);
    await source.file.close();
    await rm(sparse, { force: true });
  });

  it('aborts before rename when the streamed sha256 misses the pre-hash', async () => {
    const source = path.join(local, 'pinned.txt');
    await writeFile(source, 'artifact-bytes');
    const target = await prepareManualSftp(ssh, host.id, host.username, '.');
    const wrong = await ssh.withSftpSession(host.id, async (sftp) => streamSftpUpload(sftp, {
      localPath: source, directory: target.directory, name: 'pinned.txt',
      check: () => undefined, touch: () => undefined, expectedSha256: '0'.repeat(64) }));
    expect(wrong.status).toBe('hash-mismatch');
    expect(wrong.sha256).not.toBe('0'.repeat(64));
    expect(files.has('/upload/pinned.txt')).toBe(false);
    expect([...files.keys()].some((entry) => entry.includes('.cloudhelm-upload-'))).toBe(false);
    const correct = await ssh.withSftpSession(host.id, async (sftp) => streamSftpUpload(sftp, {
      localPath: source, directory: target.directory, name: 'pinned.txt',
      check: () => undefined, touch: () => undefined, expectedSha256: wrong.sha256 }));
    expect(correct.status).toBe('uploaded');
    expect(files.get('/upload/pinned.txt')?.toString()).toBe('artifact-bytes');
  });
});
