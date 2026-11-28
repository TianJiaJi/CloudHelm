import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PublishPackageCredentials, verifiedPublishResult } from '../../../apps/desktop/src/worker/publish-package-credentials.js';
import { buildPublishPlan, type OperationResult, type ProposedOperation } from '@cloudhelm/core';
import type { PublishPackageView } from '@cloudhelm/contracts';

type Command = Extract<ProposedOperation, { kind: 'command' }>;

/** Synthetic credentials only; nothing here touches a real host or secret. */
const PASSWORD = 'synthetic-fixture-password';
const WRONG = 'synthetic-wrong-password';

function makePlan(fileNames: [string, string]): PublishPackageView {
  return {
    id: 'pkg-fixture',
    files: fileNames.map((name, index) => ({
      path: `/srv/fixture/${name}`,
      sha256: 'a'.repeat(63) + `${index}`,
      bytes: 16 + index,
      owner: 'root:root',
      mode: '644',
      operationIds: [`op-${index}-stage`, `op-${index}-candidate`, `op-${index}-commit`],
    })),
  };
}

function suOperation(plan: PublishPackageView, fileIndex: number, phase: 'candidate' | 'commit',
  overrides: Partial<ProposedOperation['scope']> = {}): Command {
  const file = plan.files[fileIndex]!;
  const input = {
    targetPath: file.path, contentSha256: file.sha256, contentBytes: file.bytes,
    mode: file.mode, owner: file.owner, stagingPath: `/tmp/.cloudhelm-publish-${fileIndex}.staging`,
    nonce: `${fileIndex}abcdef0123456789`,
  };
  const built = buildPublishPlan(input)!;
  return {
    kind: 'command',
    id: phase === 'candidate' ? file.operationIds[1]! : file.operationIds[2]!,
    toolCallId: `tool-${fileIndex}`,
    command: phase === 'candidate' ? built.wrappedCandidateCommand : built.wrappedCommitCommand,
    publishRecipe: { phase, input },
    privilege: 'root',
    scope: {
      taskId: 'task-1', hostId: 'host-1', terminalId: 'term-1', terminalGeneration: 1,
      connectionGeneration: 7, cwd: '/', runAs: 'root', loginAs: 'fixture-user',
      policyRevision: 1, protectedPaths: [], allowedWorkingRoots: [], goal: 'fixture',
      ...overrides,
    },
  } as Command;
}

function makeScope(overrides: Record<string, unknown> = {}) {
  return {
    taskId: 'task-1', hostId: 'host-1', loginAs: 'fixture-user', connectionGeneration: 7,
    current: () => true, ...overrides,
  };
}

function openPackage(credentials: PublishPackageCredentials, plan = makePlan(['a.txt', 'b.txt']),
  scope = makeScope()) {
  return credentials.open(scope, plan, new AbortController().signal);
}

describe('publish package credential buffer: success and reuse', () => {
  it('stores one manual entry on the first challenge and reuses it for the remaining three', () => {
    const credentials = new PublishPackageCredentials();
    const plan = makePlan(['a.txt', 'b.txt']);
    openPackage(credentials, plan);
    const delivered: string[] = [];
    // File 1 candidate: consent + single manual entry.
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    expect(first.offerReuse).toBe(true);
    expect(first.choose(true)).toBe(true);
    expect(first.reuse((value) => { delivered.push(value); return false; })).toBe('manual');
    expect(first.remember(PASSWORD)).toBe(true);
    first.complete(true);
    // Remaining three challenges reuse the buffer without a new manual entry.
    for (const [fileIndex, phase] of [[0, 'commit'], [1, 'candidate'], [1, 'commit']] as const) {
      const attempt = credentials.enter(suOperation(plan, fileIndex, phase), 7, () => true)!;
      expect(attempt.offerReuse).toBe(false);
      expect(attempt.reuse((value) => { delivered.push(value); return true; })).toBe('sent');
      attempt.complete(true);
    }
    expect(delivered).toEqual([PASSWORD, PASSWORD, PASSWORD]);
  });

  it('keeps manual preference per package and re-asks on every challenge when reuse is declined', () => {
    const credentials = new PublishPackageCredentials();
    const plan = makePlan(['a.txt', 'b.txt']);
    openPackage(credentials, plan);
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    expect(first.choose(false)).toBe(true);
    expect(first.remember(PASSWORD)).toBe(true);
    first.complete(true);
    const second = credentials.enter(suOperation(plan, 0, 'commit'), 7, () => true)!;
    expect(second.reuse(() => true)).toBe('manual');
    expect(second.remember(PASSWORD)).toBe(true);
    second.complete(true);
  });
});

describe('publish package credential buffer: errors, revocation and clearing', () => {
  it('revokes the whole package after an unverified result and refuses later challenges', () => {
    const credentials = new PublishPackageCredentials();
    const plan = makePlan(['a.txt', 'b.txt']);
    openPackage(credentials, plan);
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    first.choose(true);
    first.remember(PASSWORD);
    first.complete(false);
    expect(() => credentials.enter(suOperation(plan, 0, 'commit'), 7, () => true))
      .toThrowError(/binding invalidated|scope unavailable/u);
  });

  it('zero-fills and drops the buffer on revocation so a stale reference cannot yield the password', () => {
    const fill = vi.spyOn(Buffer.prototype, 'fill');
    const credentials = new PublishPackageCredentials();
    const plan = makePlan(['a.txt', 'b.txt']);
    openPackage(credentials, plan);
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    first.choose(true);
    first.remember(PASSWORD);
    credentials.revokeTask('task-1');
    expect(fill).toHaveBeenCalledWith(0);
    fill.mockRestore();
    expect(() => credentials.enter(suOperation(plan, 0, 'commit'), 7, () => true))
      .toThrowError(/binding invalidated/u);
  });

  it('expires the buffer after the TTL and refuses reuse without a fresh manual entry', () => {
    let clock = 1_000_000;
    const credentials = new PublishPackageCredentials(300_000, () => clock);
    const plan = makePlan(['a.txt', 'b.txt']);
    openPackage(credentials, plan);
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    first.choose(true);
    first.remember(PASSWORD);
    first.complete(true);
    clock += 300_001;
    expect(() => credentials.enter(suOperation(plan, 0, 'commit'), 7, () => true))
      .toThrowError(/binding invalidated/u);
  });

  it('refuses challenges from a dead task scope, another host, or a newer connection generation', () => {
    const credentials = new PublishPackageCredentials();
    const plan = makePlan(['a.txt', 'b.txt']);
    openPackage(credentials, plan);
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    first.choose(true);
    first.remember(PASSWORD);
    first.complete(true);
    expect(() => credentials.enter(suOperation(plan, 0, 'commit'), 8, () => true))
      .toThrowError(/binding invalidated/u);
    expect(() => credentials.enter(suOperation(plan, 0, 'commit', { hostId: 'other-host' }), 7, () => true))
      .toThrowError(/binding invalidated/u);
    let alive = true;
    const deadPackage = new PublishPackageCredentials();
    const deadPlan = makePlan(['c.txt', 'd.txt']);
    deadPackage.open(makeScope({ current: () => alive }), deadPlan, new AbortController().signal);
    alive = false;
    expect(() => deadPackage.enter(suOperation(deadPlan, 0, 'candidate'), 7, () => true))
      .toThrowError(/binding invalidated/u);
  });

  it('aborts the package when the opening signal fires and clears the buffer', () => {
    const credentials = new PublishPackageCredentials();
    const plan = makePlan(['a.txt', 'b.txt']);
    const controller = new AbortController();
    credentials.open(makeScope(), plan, controller.signal);
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    first.choose(true);
    first.remember(PASSWORD);
    controller.abort();
    expect(() => credentials.enter(suOperation(plan, 0, 'commit'), 7, () => true))
      .toThrowError(/binding invalidated/u);
  });

  it('isolates concurrent packages per task: one task password never serves another', () => {
    const credentials = new PublishPackageCredentials();
    const planA = makePlan(['a1.txt', 'a2.txt']);
    const planB = makePlan(['b1.txt', 'b2.txt']);
    const scopeB = makeScope({ taskId: 'task-2' });
    openPackage(credentials, planA);
    credentials.open(scopeB, planB, new AbortController().signal);
    const a1 = credentials.enter(suOperation(planA, 0, 'candidate'), 7, () => true)!;
    a1.choose(true);
    a1.remember(PASSWORD);
    a1.complete(true);
    // Task B's first challenge must not reuse task A's entry.
    const b1 = credentials.enter({ ...suOperation(planB, 0, 'candidate'), scope: { ...suOperation(planB, 0, 'candidate').scope, taskId: 'task-2' } } as Command, 7, () => true)!;
    expect(b1.offerReuse).toBe(true);
    expect(b1.choose(true)).toBe(true);
    expect(b1.reuse(() => true)).toBe('manual');
    expect(b1.remember(WRONG)).toBe(true);
    b1.complete(true);
    const a2 = credentials.enter(suOperation(planA, 0, 'commit'), 7, () => true)!;
    expect(a2.reuse((value) => value === PASSWORD)).toBe('sent');
    a2.complete(true);
    // Task B's second challenge reuses task B's own entry, never task A's password.
    const b2Delivered: string[] = [];
    const b2 = credentials.enter({ ...suOperation(planB, 0, 'commit'), scope: { ...suOperation(planB, 0, 'commit').scope, taskId: 'task-2' } } as Command, 7, () => true)!;
    expect(b2.offerReuse).toBe(false);
    expect(b2.reuse((value) => { b2Delivered.push(value); return true; })).toBe('sent');
    expect(b2Delivered).toEqual([WRONG]);
    b2.complete(true);
  });
});

describe('publish package credential buffer: duplicate and late responses', () => {
  let credentials: PublishPackageCredentials;
  let plan: PublishPackageView;
  beforeEach(() => {
    credentials = new PublishPackageCredentials();
    plan = makePlan(['a.txt', 'b.txt']);
    openPackage(credentials, plan);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('accepts the consent choice only once and rejects a repeated or contradictory answer', () => {
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    expect(first.choose(true)).toBe(true);
    expect(first.choose(false)).toBe(false);
    expect(first.choose(true)).toBe(false);
  });

  it('rejects a duplicated password submission for the same challenge', () => {
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    first.choose(true);
    expect(first.remember(PASSWORD)).toBe(true);
    expect(first.remember(PASSWORD)).toBe(false);
    expect(first.reuse(() => true)).toBe('refused');
  });

  it('rejects a late reuse delivery after the attempt already finished', () => {
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    first.choose(true);
    first.remember(PASSWORD);
    first.complete(true);
    expect(first.reuse(() => true)).toBe('refused');
  });

  it('ignores a second completion and never advances the phase twice', () => {
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    first.choose(true);
    first.remember(PASSWORD);
    first.complete(true);
    first.complete(true);
    const second = credentials.enter(suOperation(plan, 0, 'commit'), 7, () => true)!;
    expect(second.offerReuse).toBe(false);
    expect(second.reuse(() => true)).toBe('sent');
    second.complete(true);
    second.complete(true);
    // next advanced exactly twice: file 1 commit done, file 2 candidate expected.
    const third = credentials.enter(suOperation(plan, 1, 'candidate'), 7, () => true)!;
    expect(third).toBeDefined();
  });

  it('binds every challenge to its frozen operation identity and plan input', () => {
    const first = credentials.enter(suOperation(plan, 0, 'candidate'), 7, () => true)!;
    first.choose(true);
    first.remember(PASSWORD);
    first.complete(true);
    const tampered = suOperation(plan, 0, 'commit');
    tampered.publishRecipe = { ...tampered.publishRecipe!, input: { ...tampered.publishRecipe!.input, contentSha256: 'f'.repeat(64) } };
    expect(() => credentials.enter(tampered, 7, () => true)).toThrowError(/binding invalidated/u);
  });
});

describe('verifiedPublishResult acceptance gate', () => {
  const plan = makePlan(['a.txt', 'b.txt']);
  const op = suOperation(plan, 0, 'candidate');

  function result(overrides: Partial<OperationResult>): OperationResult {
    const built = buildPublishPlan(op.publishRecipe!.input)!;
    return { operationId: op.id, status: 'succeeded', exitCode: 0,
      stdoutTail: `${op.publishRecipe!.input.contentSha256}  ${built.candidatePath}\n`,
      ...overrides } as OperationResult;
  }

  it('accepts only an exact operation, zero exit, clean privilege and matching hash sentinel', () => {
    expect(verifiedPublishResult(op, result({}))).toBe(true);
    expect(verifiedPublishResult(op, result({ operationId: 'other-op' }))).toBe(false);
    expect(verifiedPublishResult(op, result({ exitCode: 1 }))).toBe(false);
    expect(verifiedPublishResult(op, result({ privilege: { method: 'su', stage: 'authentication', code: 'cancelled', source: 'transport', businessCommand: 'not-started', recovery: 'user-action' } }))).toBe(false);
    expect(verifiedPublishResult(op, result({ stdoutTail: 'unrelated output' }))).toBe(false);
  });
});
