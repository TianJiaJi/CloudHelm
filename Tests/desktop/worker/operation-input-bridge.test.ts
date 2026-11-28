import { afterEach, describe, expect, it, vi } from 'vitest';
import { InteractionCoordinator, TerminalManager } from '@cloudhelm/application';
import { BashAnalyzer, type SshTransport } from '@cloudhelm/adapters';
import { operationFingerprint, suPtyCommand, type InputRequest, type ProposedOperation, type RawTerminal } from '@cloudhelm/core';
import { OperationInputBridge } from '../../../apps/desktop/src/worker/operation-input-bridge.js';

class FakeTerminal implements RawTerminal {
  writes: string[] = [];
  commands: string[] = [];
  answers: Array<{ id: string; answer: string | null }> = [];
  private listener?: (data: string) => void;
  private exited?: (code: number | undefined) => void;
  private authentication?: (challenge: { id: string; prompt?: string }) => void;
  private waiting?: string;
  async execute(command: string): Promise<void> { this.commands.push(command); }
  onExit(listener: (code: number | undefined) => void): void { this.exited = listener; }
  onAuthentication(listener: (challenge: { id: string; prompt?: string }) => void): void { this.authentication = listener; }
  answerAuthentication(id: string, answer: string | null): boolean {
    if (this.waiting !== id || (answer !== null && /[\r\n\u0000]/u.test(answer))) return false;
    this.answers.push({ id, answer }); this.waiting = undefined; return true;
  }
  challenge(id: string): void { this.waiting = id; this.authentication?.({ id, prompt: 'sudo' }); }
  complete(code = 0): void { this.waiting = undefined; this.exited?.(code); }
  write(data: string): void { this.writes.push(data); }
  resize(): void {}
  close(): void {}
  onData(listener: (data: string) => void): void { this.listener = listener; }
  onClose(): void {}
  emit(data: string): void { this.listener?.(data); }
}

function fixture(command = 'sudo apt install docker.io', overrides: { privilege?: 'root'; executionChannel?: 'native-pty' } = {}) {
  const channel = new FakeTerminal();
  const terminal = new TerminalManager({ data() {}, state() {} });
  const terminalId = terminal.open('host', channel, 'task');
  const requests: InputRequest[] = [];
  const coordinator = new InteractionCoordinator(terminal, { opened: (request) => requests.push(request), closed() {} });
  let generation = 1;
  const ssh = { connectionGeneration: () => generation } as unknown as SshTransport;
  const auto = vi.fn();
  const bridge = new OperationInputBridge(terminal, ssh, coordinator, auto);
  const operation: ProposedOperation = { id: 'op', kind: 'command', command, ...overrides, scope: {
    taskId: 'task', hostId: 'host', cwd: '/', runAs: 'deploy', terminalId,
    terminalGeneration: 1, policyRevision: 1, allowedWorkingRoots: ['/srv'], protectedPaths: [], goal: 'Install service'
  } };
  const abort = new AbortController();
  const result = bridge.execute(operation, operationFingerprint(operation), abort.signal);
  const ready = () => vi.waitFor(() => expect(channel.commands).toEqual([command]), { timeout: 15000 });
  const auth = () => channel.challenge(`challenge-${requests.length}`);
  return { channel, terminal, terminalId, coordinator, requests, auto, result, ready, auth, abort, bridge,
    again: (id: string, nextCommand = command) => {
      const next = { ...operation, id, command: nextCommand };
      return bridge.execute(next, operationFingerprint(next), abort.signal);
    },
    disconnect: () => { generation++; } };
}

afterEach(() => vi.useRealTimers());

describe('ordinary sudo commands with isolated authentication', () => {
  it('requests credentials only when each sudo in a compound command actually asks', async () => {
    const f = fixture("sudo ls /root; echo '--- content ---'; sudo cat /root/test"); await f.ready();
    expect(f.requests).toEqual([]);
    f.auth(); await f.coordinator.answer(f.requests[0]!.id, 'first-password');
    f.channel.emit('--- content ---\r\n');
    f.auth(); await f.coordinator.answer(f.requests[1]!.id, 'second-password');
    f.channel.complete();
    expect((await f.result).status).toBe('succeeded');
    expect(f.channel.writes).toEqual([]);
    expect(f.channel.answers).toHaveLength(2);
  });
  it('executes the exact reviewed command; only a transport challenge can request a password', async () => {
    const f = fixture('sudo od -c /root/test/test'); await f.ready();
    f.channel.emit('Password: '); expect(f.requests).toHaveLength(0);
    f.auth(); expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.reason).toContain('sudo od -c /root/test/test');
    expect(f.requests[0]!.reason).toContain('Install service');
    expect(await f.coordinator.answer(f.requests[0]!.id, 'one-password')).toBe(true);
    expect(f.channel.answers).toEqual([{ id: 'challenge-0', answer: 'one-password' }]);
    expect(f.channel.commands).toEqual(['sudo od -c /root/test/test']);
    expect(f.channel.writes).toEqual([]);
    expect(await f.coordinator.answer(f.requests[0]!.id, 'repeat')).toBe(false);
    f.channel.complete(); await f.result;
  });

  it.each(['sudo ls /root | cat', "su root -c 'cat /root/test'", 'sudo -S cat /root/test'])(
    'stops an unsupported form without converting it into a script: %s', async (command) => {
      const f = fixture(command);
      expect(await f.result).toMatchObject({ status: 'failed', requiresUserAction: true });
      expect(f.channel.commands).toEqual([]); expect(f.requests).toEqual([]);
    }
  );

  it('pauses when sudo rejects authentication', async () => {
    const f = fixture('sudo ls /root'); await f.ready(); f.auth();
    await f.coordinator.answer(f.requests[0]!.id, 'wrong');
    f.channel.emit('sudo: 1 incorrect password attempt\r\n'); f.channel.complete(1);
    expect(await f.result).toMatchObject({ status: 'failed', requiresUserAction: true });
    expect(f.terminal.isAgentOwner(f.terminalId)).toBe(false);
  });

  it('keeps a payload failure distinct from sudo authentication failure', async () => {
    const f = fixture('sudo ls /root/missing'); await f.ready();
    f.channel.emit('ls: no such file\r\n'); f.channel.complete(2);
    expect((await f.result).requiresUserAction).not.toBe(true);
    expect(f.terminal.isAgentOwner(f.terminalId)).toBe(true);
  });

  it.each(['exit', 'takeover', 'cancel', 'disconnect'] as const)('invalidates a waiting password on %s', async (event) => {
    const f = fixture(); await f.ready(); f.auth();
    if (event === 'exit') { f.channel.complete(); await f.result; }
    if (event === 'takeover') f.terminal.takeOver(f.terminalId);
    if (event === 'cancel') f.abort.abort();
    if (event === 'disconnect') { f.disconnect(); f.terminal.suspend(f.terminalId); }
    expect(await f.coordinator.answer(f.requests[0]!.id, 'late-secret')).toBe(false);
    expect(f.channel.answers.some((answer) => answer.answer === 'late-secret')).toBe(false);
    expect(f.channel.writes).toEqual([]);
    await f.result;
  });

  it('expires a password popup and rejects newline injection', async () => {
    const f = fixture(); await f.ready(); f.auth();
    expect(await f.coordinator.answer(f.requests[0]!.id, 'secret\necho injected')).toBe(false);
    expect((await f.result).status).toBe('unknown');
    expect(f.channel.writes).toEqual([]);
  });

  it('times out without sending credentials or killing the remote process', async () => {
    const f = fixture(); await f.ready(); vi.useFakeTimers(); f.auth();
    await vi.advanceTimersByTimeAsync(120_001);
    expect(await f.coordinator.answer(f.requests[0]!.id, 'late')).toBe(false);
    expect((await f.result).status).toBe('unknown'); expect(f.channel.writes).toEqual([]);
  });

  it('bounds repeated authentication attempts', async () => {
    const f = fixture(); await f.ready();
    for (let i = 0; i < 3; i++) { f.auth(); await f.coordinator.answer(f.requests[i]!.id, 'wrong'); }
    f.auth(); expect(f.requests).toHaveLength(3);
    expect((await f.result).status).toBe('unknown');
  });
});

describe('bounded ordinary apt confirmation', () => {
  it('answers through normal process input after a zero-removal summary', async () => {
    const f = fixture(); await f.ready();
    const output = '0 upgraded, 3 newly installed, 0 to remove and 0 not upgraded.\r\nDo you want to continue? [Y/n] ';
    f.channel.emit(output); f.channel.emit(output);
    expect(f.channel.writes).toEqual(['y\n']); expect(f.channel.answers).toEqual([]);
    expect(f.auto).toHaveBeenCalledOnce(); f.channel.complete(); await f.result;
  });

  it.each(['0 to remove\n', '0 upgraded, 3 newly installed, 2 to remove and 0 not upgraded.\n'])(
    'refuses ambiguous or changed impacts', async (summary) => {
      const f = fixture('apt install docker.io'); await f.ready();
      f.channel.emit(`${summary}Do you want to continue? [Y/n] `);
      expect((await f.result).status).toBe('unknown'); expect(f.channel.writes).toEqual(['n\n']);
    }
  );
});


it('reuses only successfully verified credentials, with no ordinary stdin or second popup', async () => {
  const f = fixture('sudo docker ps'); await f.ready(); f.auth();
  await f.coordinator.answer(f.requests[0]!.id, 'verified-fixture'); f.channel.complete();
  expect(await f.result).toMatchObject({ authentication: 'succeeded' });
  const next = f.again('second'); await vi.waitFor(() => expect(f.channel.commands).toHaveLength(2), { timeout: 15_000 });
  f.channel.challenge('second-auth'); expect(f.requests).toHaveLength(1);
  expect(f.channel.answers.at(-1)).toEqual({ id: 'second-auth', answer: 'verified-fixture' });
  f.channel.complete(); await next; expect(f.channel.writes).toEqual([]); f.bridge.clearTask('task');
});

it('forgets a reused password when challenged again, and prompts instead of looping', async () => {
  const f = fixture('sudo docker ps'); await f.ready(); f.auth();
  await f.coordinator.answer(f.requests[0]!.id, 'old'); f.channel.complete(); await f.result;
  const next = f.again('second'); await vi.waitFor(() => expect(f.channel.commands).toHaveLength(2), { timeout: 15_000 });
  f.channel.challenge('cached'); f.channel.challenge('retry'); expect(f.requests).toHaveLength(2);
  await f.coordinator.answer(f.requests[1]!.id, 'new'); f.channel.emit('Sorry, try again.\n'); f.channel.complete();
  expect(await next).toMatchObject({ status: 'succeeded', authentication: 'succeeded' }); f.bridge.clearTask('task');
});

it('does not cache a password after a failed operation, or retain it after a task pause', async () => {
  const f = fixture('sudo docker ps'); await f.ready(); f.auth();
  await f.coordinator.answer(f.requests[0]!.id, 'unverified'); f.channel.emit('payload failed\n'); f.channel.complete(1); await f.result;
  const next = f.again('second'); await vi.waitFor(() => expect(f.channel.commands).toHaveLength(2), { timeout: 15_000 });
  f.channel.challenge('second'); expect(f.requests).toHaveLength(2);
  await f.coordinator.answer(f.requests[1]!.id, 'verified'); f.channel.complete(); await next;
  f.bridge.clearTask('task');
  const third = f.again('third'); await vi.waitFor(() => expect(f.channel.commands).toHaveLength(3), { timeout: 15_000 });
  f.channel.challenge('third'); expect(f.requests).toHaveLength(3); f.channel.complete(); await third;
});

it('does not suspend a live task for an unsupported sudo status probe', async () => {
  const f = fixture('sudo -n -l');
  expect(await f.result).toMatchObject({ status: 'failed', failureKind: 'unsupported', effects: 'none' });
  expect(f.terminal.isAgentOwner(f.terminalId)).toBe(true); expect(f.channel.commands).toEqual([]);
});

it('refuses the sudo -n true capability probe without dispatching it', async () => {
  const f = fixture('sudo -n true');
  expect(await f.result).toMatchObject({ status: 'failed', failureKind: 'unsupported', effects: 'none' });
  expect(f.channel.commands).toEqual([]);
});

it('distinguishes sudo -n requiring a password without laundering possible effects or guessing password rejection', async () => {
  const f = fixture('sudo -n docker ps'); await f.ready(); f.channel.emit('sudo: a password is required\n'); f.channel.complete(1);
  expect(await f.result).toMatchObject({ authentication: 'required', effects: 'possible', requiresUserAction: false,
    privilege: { code: 'authentication-required', source: 'output-inference', businessCommand: 'unknown' } });
  expect(f.terminal.isAgentOwner(f.terminalId)).toBe(true);
});

describe('backend-built su wrap with isolated root authentication', () => {
  const wrap = async (business: string) => {
    const command = suPtyCommand(await new BashAnalyzer().analyze(business), '/srv');
    if (command === undefined) throw new Error(`su wrap unavailable for: ${business}`);
    return command;
  };

  it('dispatches the wrap verbatim and routes the root password through the su window', async () => {
    const f = fixture(await wrap('cat /root/test'), { privilege: 'root', executionChannel: 'native-pty' });
    await f.ready();
    expect(f.requests).toEqual([]);
    f.auth();
    expect(f.requests[0]!).toMatchObject({ kind: 'secret', recipient: 'su', prompt: 'su 身份验证' });
    expect(f.requests[0]!.reason).toContain('cat /root/test');
    expect(await f.coordinator.answer(f.requests[0]!.id, 'root-password')).toBe(true);
    expect(f.channel.answers).toEqual([{ id: 'challenge-0', answer: 'root-password' }]);
    expect(f.channel.writes).toEqual([]);
    f.channel.complete(0);
    expect((await f.result).status).toBe('succeeded');
  });

  it('closes the waiting window without a password on cancel and reports the unknown result', async () => {
    const f = fixture(await wrap('cat /root/test'), { privilege: 'root', executionChannel: 'native-pty' });
    await f.ready(); f.auth();
    f.abort.abort();
    expect(await f.coordinator.answer(f.requests[0]!.id, 'late-root')).toBe(false);
    expect(f.channel.answers).toEqual([{ id: 'challenge-0', answer: null }]);
    expect(f.channel.writes).toEqual([]);
    expect((await f.result).status).toBe('unknown');
    expect(f.terminal.isAgentOwner(f.terminalId)).toBe(false);
  });

  it('answers a bounded apt confirmation inside the su session', async () => {
    const f = fixture(await wrap('apt install docker.io'), { privilege: 'root', executionChannel: 'native-pty' });
    await f.ready(); f.auth();
    await f.coordinator.answer(f.requests[0]!.id, 'root-password');
    const output = '0 upgraded, 3 newly installed, 0 to remove and 0 not upgraded.\r\nDo you want to continue? [Y/n] ';
    f.channel.emit(output); f.channel.emit(output);
    expect(f.channel.writes).toEqual(['y\n']);
    expect(f.channel.answers).toEqual([{ id: 'challenge-0', answer: 'root-password' }]);
    expect(f.auto).toHaveBeenCalledOnce();
    f.channel.complete(0);
    expect((await f.result).status).toBe('succeeded');
  });

  it('still refuses a model-shaped su even with privilege root', async () => {
    const f = fixture("su root -c 'cat /root/test'", { privilege: 'root' });
    expect(await f.result).toMatchObject({ status: 'failed', requiresUserAction: true });
    expect(f.channel.commands).toEqual([]);
    expect(f.requests).toEqual([]);
  });
});
