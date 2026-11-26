import type { PublishPackageView } from '@cloudhelm/contracts';
import { buildPublishPlan, parsePublishHash, type OperationResult, type ProposedOperation } from '@cloudhelm/core';

type Command = Extract<ProposedOperation, { kind: 'command' }>;
interface PackageScope {
  taskId: string; hostId: string; loginAs: string; connectionGeneration: number;
  current(): boolean;
}

interface Entry {
  scope: PackageScope; plan: PublishPackageView; controller: AbortController;
  next: number; pending: boolean; preference: 'unset' | 'manual' | 'reuse';
  terminal?: { id: string; generation: number };
  buffer?: Buffer; expiresAt?: number; timer?: ReturnType<typeof setTimeout>;
}

export function verifiedPublishResult(op: Command, result: OperationResult): boolean {
  const recipe = op.publishRecipe;
  if (!recipe || result.operationId !== op.id || result.status !== 'succeeded' || result.exitCode !== 0
    || result.privilege || result.requiresUserAction || result.outputCapture?.truncated) return false;
  const plan = buildPublishPlan(recipe.input);
  return !!plan && parsePublishHash(result.stdoutTail, plan.candidatePath) === recipe.input.contentSha256
    && (recipe.phase === 'candidate' || parsePublishHash(result.stdoutTail, recipe.input.targetPath) === recipe.input.contentSha256);
}

export interface PublishAuthenticationAttempt {
  readonly offerReuse: boolean;
  choose(reuse: boolean): boolean;
  reuse(deliver: (value: string) => boolean): 'manual' | 'sent' | 'refused';
  remember(value: string): boolean;
  complete(verified: boolean): void;
}

/** In-process, non-serializable and task-scoped. Never passed to an Agent tool or renderer. */
export class PublishPackageCredentials {
  private readonly active = new Map<string, Entry>();
  constructor(private readonly ttlMs = 300_000, private readonly now = Date.now) {}

  open(scope: PackageScope, plan: PublishPackageView, signal: AbortSignal): { signal: AbortSignal; close(): void } {
    signal.throwIfAborted();
    if (!scope.current() || this.active.has(scope.taskId)) throw new Error('Publish authentication scope unavailable');
    const controller = new AbortController();
    const entry: Entry = { scope, plan, controller, next: 0, pending: false, preference: 'unset' };
    const abort = () => this.revoke(entry);
    signal.addEventListener('abort', abort, { once: true });
    this.active.set(scope.taskId, entry);
    return { signal: controller.signal, close: () => {
      signal.removeEventListener('abort', abort);
      this.revoke(entry);
      if (this.active.get(scope.taskId) === entry) this.active.delete(scope.taskId);
    } };
  }

  revokeTask(taskId: string): void {
    const entry = this.active.get(taskId);
    if (entry) this.revoke(entry);
  }

  enter(op: Command, connection: number, current: () => boolean): PublishAuthenticationAttempt | undefined {
    const entry = this.active.get(op.scope.taskId);
    if (!entry || !entry.plan.files.some((file) => file.operationIds[1] === op.id || file.operationIds[2] === op.id)) return undefined;
    const file = entry.plan.files[Math.floor(entry.next / 2)];
    const phase = entry.next % 2 === 0 ? 'candidate' : 'commit';
    const index = entry.next;
    const scope = op.scope;
    const expected = file?.operationIds[phase === 'candidate' ? 1 : 2];
    const recipe = op.publishRecipe;
    if (!this.valid(entry, current) || entry.pending || expected !== op.id || !recipe || recipe.phase !== phase
      || op.privilege !== 'root' || scope.runAs !== 'root' || scope.hostId !== entry.scope.hostId
      || scope.loginAs !== entry.scope.loginAs || connection !== entry.scope.connectionGeneration
      || recipe.input.targetPath !== file?.path || recipe.input.contentSha256 !== file.sha256
      || recipe.input.contentBytes !== file.bytes || recipe.input.mode !== file.mode || recipe.input.owner !== file.owner
      || (entry.terminal && (entry.terminal.id !== scope.terminalId || entry.terminal.generation !== scope.terminalGeneration))) {
      this.revoke(entry); throw new Error('Publish authentication binding invalidated');
    }
    entry.terminal ??= { id: scope.terminalId, generation: scope.terminalGeneration };
    entry.pending = true;
    let sent = false, finished = false;
    const usable = () => !finished && entry.pending && entry.next === index && this.valid(entry, current);
    return {
      offerReuse: index === 0,
      choose: (reuse) => {
        if (!usable() || index !== 0 || entry.preference !== 'unset') return false;
        entry.preference = reuse ? 'reuse' : 'manual';
        return true;
      },
      reuse: (deliver) => {
        if (!usable() || sent) { this.revoke(entry); return 'refused'; }
        if (index === 0 || entry.preference !== 'reuse') return 'manual';
        const buffer = entry.buffer;
        if (!buffer) { this.revoke(entry); return 'refused'; }
        sent = true;
        try { if (deliver(buffer.toString('utf8'))) return 'sent'; }
        catch { /* Revoke without retaining the error source. */ }
        this.revoke(entry);
        return 'refused';
      },
      remember: (value) => {
        if (!usable() || sent) { this.revoke(entry); return false; }
        sent = true;
        if (index === 0 && entry.preference === 'reuse') {
          entry.buffer = Buffer.from(value, 'utf8');
          const ttl = Math.min(this.ttlMs, 300_000);
          entry.expiresAt = this.now() + ttl;
          entry.timer = setTimeout(() => this.revoke(entry), ttl);
          entry.timer.unref();
        }
        return true;
      },
      complete: (verified) => {
        if (finished) return;
        const accepted = verified && usable() && (entry.preference !== 'reuse' || sent);
        finished = true;
        if (!accepted) { this.revoke(entry); return; }
        entry.pending = false;
        entry.next++;
      }
    };
  }

  private valid(entry: Entry, current: () => boolean): boolean {
    try {
      return !entry.controller.signal.aborted && entry.scope.current() && current()
        && (entry.expiresAt === undefined || this.now() < entry.expiresAt);
    } catch { return false; }
  }

  private revoke(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.buffer?.fill(0);
    entry.buffer = undefined;
    entry.controller.abort();
  }
}
