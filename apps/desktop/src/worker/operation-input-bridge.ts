import { InteractionCoordinator, SudoCredentialCache, type InteractionSink, type TerminalManager } from '@cloudhelm/application';
import { BashAnalyzer, SshTransport } from '@cloudhelm/adapters';
import { canOfferSuFallback, describeSudoOutcome, isSudoStatusProbe, isSudo, nativePtySuEligible, operationFingerprint, type CommandAnalysis, type ExecutionOptions, type InputRequest, type OperationExecutor, type OperationResult, type ProposedOperation } from '@cloudhelm/core';
import { aptHasNoRemovals, inputPlan } from './operation-input-plan.js';
import { verifiedPublishResult, type PublishPackageCredentials } from './publish-package-credentials.js';

type Command = Extract<ProposedOperation, { kind: 'command' }>;

/** The reviewed command remains unchanged. Only the process transport owns sudo's credential channel. */
export class OperationInputBridge implements OperationExecutor {
  private readonly analyzer = new BashAnalyzer();
  private readonly credentials = new SudoCredentialCache();
  clearTask(taskId: string): void {
    this.credentials.clearTask(taskId);
    this.publishCredentials?.revokeTask(taskId);
  }
  clearTerminal(terminalId: string): void { this.credentials.clearTerminal(terminalId); }

  constructor(private readonly terminal: TerminalManager, private readonly ssh: SshTransport,
    private readonly interactions: InteractionCoordinator,
    private readonly onAutoConfirmation?: (taskId: string, hostId: string) => void,
    private readonly onCredentialReuse?: (taskId: string, hostId: string, operationId: string) => void,
    private readonly publishCredentials?: PublishPackageCredentials) {}

  async execute(operation: ProposedOperation, fingerprint: string, signal?: AbortSignal, options?: ExecutionOptions): Promise<OperationResult> {
    if (operation.kind !== 'command') return this.terminal.execute(operation, fingerprint, signal, options);
    const { hostId, terminalId, taskId, terminalGeneration } = operation.scope;
    const connectionGeneration = this.ssh.connectionGeneration(hostId);
    const current = () => !signal?.aborted && operationFingerprint(operation) === fingerprint
      && options?.isAuthorized?.() !== false && this.terminal.hostOf(terminalId) === hostId
      && this.terminal.taskOf(terminalId) === taskId && this.terminal.isAgentOwner(terminalId)
      && this.terminal.currentGeneration(terminalId) === terminalGeneration
      && this.ssh.connectionGeneration(hostId) === connectionGeneration;
    if (!current()) throw new Error('Operation authorization expired');
    const analysis = await this.analyzer.analyze(operation.command);
    if (analysis.hasError) throw new Error('Cannot authenticate an incomplete command parse');
    if (!current()) throw new Error('Operation authorization expired during analysis');
    if (isSudoStatusProbe(analysis)) return { operationId: operation.id, status: 'failed', failureKind: 'unsupported', effects: 'none',
      stdoutTail: 'No command sent. sudo status/list/validate probes are not supported by isolated per-operation authentication and do not establish whether the next sudo command can work. Execute the actual bounded sudo operation through normal review; the private authentication channel will request input when needed. This is a recoverable tool limitation, not an authentication rejection.' };
    const plan = inputPlan(analysis);
    if (!plan) {
      if (operation.privilege === 'root' && nativePtySuEligible(operation, analysis)) {
        return this.dispatchSuWrap(operation, analysis, fingerprint, signal, options, current);
      }
      if (analysis.calls.some((call) => /(?:^|\/)(?:sudo|su)$/u.test(call.name))) {
        this.terminal.suspend(terminalId);
        return { operationId: operation.id, status: 'failed', requiresUserAction: true, failureKind: 'unsupported', effects: 'none',
          stdoutTail: 'This authentication form requires manual takeover; no command was sent. Do not wrap it or switch tools to bypass this result.' };
      }
      return this.terminal.execute(operation, fingerprint, signal, options);
    }
    const binding = { ...operation.scope, connectionGeneration };
    let lastAnswer: Buffer | undefined;
    let reused = false;
    const dropAnswer = () => { lastAnswer?.fill(0); lastAnswer = undefined; };
    let active = true;
    let interrupted: OperationResult['privilege'];
    let waiting: string | undefined;
    let attempts = 0;
    const maxAttempts = 3 * Math.max(1, analysis.steps?.filter(({ call }) => isSudo(call)).length ?? 0);
    const cancel = (code: 'cancelled' | 'timeout' | 'attempts-exhausted' | 'transport-unavailable' = 'cancelled') => {
      if (!active) return;
      if (plan.auth) interrupted ??= { method: 'sudo', stage: 'authentication', code, source: 'transport', businessCommand: 'unknown', recovery: 'user-action' };
      this.credentials.clearTask(taskId); dropAnswer();
      if (waiting && this.terminal.hostOf(terminalId) === hostId) this.terminal.answerAuthentication(terminalId, operation.id, waiting, null);
      waiting = undefined;
      this.interactions.cancelForTerminal(terminalId);
      if (this.terminal.isAgentOwner(terminalId)) this.terminal.suspend(terminalId);
    };
    const unsubscribeAuth = this.terminal.subscribeAuthentication(terminalId, (challenge) => {
      if (!active) return;
      if (!challenge.prompt) {
        if (waiting === challenge.id) { waiting = undefined; this.interactions.cancelForTerminal(terminalId); }
        return;
      }
      if (!plan.auth || !current() || waiting || ++attempts > maxAttempts) {
        this.terminal.answerAuthentication(terminalId, operation.id, challenge.id, null);
        cancel(attempts > maxAttempts ? 'attempts-exhausted' : 'transport-unavailable'); return;
      }
      waiting = challenge.id;
      // Reuse at most once. A new challenge after reuse means it was not accepted.
      if (reused) { this.credentials.forget(binding); dropAnswer(); }
      const cached = !reused && attempts === 1 ? this.credentials.read(binding) : undefined;
      if (cached !== undefined) {
        reused = true;
        if (current() && this.terminal.answerAuthentication(terminalId, operation.id, challenge.id, cached)) {
          waiting = undefined;
          this.onCredentialReuse?.(taskId, hostId, operation.id);
          return;
        }
        this.credentials.forget(binding); cancel(); return;
      }
      const sink: InteractionSink = {
        isWaiting: (request) => active && current() && waiting === challenge.id
          && request.operationId === operation.id && request.connectionGeneration === connectionGeneration,
        deliver: async (request, answer) => {
          if (!sink.isWaiting(request)) return false;
          const sent = this.terminal.answerAuthentication(terminalId, operation.id, challenge.id, answer);
          waiting = undefined;
          if (!sent) cancel();
          else { dropAnswer(); if (operation.executionMode !== 'background') lastAnswer = Buffer.from(answer); }
          return sent;
        }
      };
      const goal = operation.scope.goal.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 160);
      const command = operation.command.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 160);
      const details: Omit<InputRequest, 'id' | 'expiresAt'> = {
        taskId, operationId: operation.id, hostId, terminalId, terminalGeneration, connectionGeneration,
        kind: 'secret', recipient: 'sudo', prompt: attempts > 1 ? `sudo 再次请求认证（${attempts}/${maxAttempts}）` : 'sudo 身份验证',
        reason: `为了完成“${goal}”，本次已审核的 sudo 命令需要密码，命令：${command || '（见审核卡片）'}。通常使用登录账户密码，特殊sudo/PAM策略可能不同；再次询问不自动等于密码错误。密码仅交给 sudo 的独立认证进程，不进入命令输入、AI 上下文或日志。成功后可在本任务运行期间内存复用最多 5 分钟；暂停、断线、认证失败或任务结束即清除。`
      };
      void this.interactions.request(details, sink).then((status) => {
        if (status !== 'submitted' && active) cancel(status === 'expired' ? current() ? 'timeout' : 'transport-unavailable' : 'cancelled');
      }).catch(() => cancel());
    });
    let output = '';
    let confirmed = false;
    const unsubscribeOutput = this.terminal.subscribeData(terminalId, (data) => {
      output = (output + data).slice(-8192);
      if (!active || !plan.aptInstall || confirmed || !current()
        || !/Do you want to continue\?\s*\[Y\/n\]\s*$/u.test(output)) return;
      if (!aptHasNoRemovals(output)) {
        this.terminal.confirmInput(terminalId, operation.id, 'n\n'); cancel(); return;
      }
      confirmed = this.terminal.confirmInput(terminalId, operation.id, 'y\n');
      if (confirmed) this.onAutoConfirmation?.(taskId, hostId);
    });
    const leaseCheck = setInterval(() => { if (!current()) cancel('transport-unavailable'); }, 100);
    const onAbort = () => cancel();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const observed = await this.terminal.execute(operation, fingerprint, signal, options);
      const result = describeSudoOutcome(analysis, interrupted ? { ...observed, privilege: interrupted, authenticationAttempts: attempts, requiresUserAction: true } : observed, attempts);
      const alternative = operation.privilege === 'root' && canOfferSuFallback(result);
      if (result.privilege && result.privilege.recovery !== 'private-input') result.requiresUserAction = !alternative;
      if (result.authentication === 'succeeded' && lastAnswer && current()) this.credentials.remember(binding, lastAnswer);
      if (result.authentication === 'failed' || result.status === 'unknown' || result.status === 'handed-over') this.credentials.clearTask(taskId);
      if (result.authentication === 'failed' && !alternative) this.terminal.suspend(terminalId);
      return result;
    } catch (error) {
      this.credentials.clearTask(taskId);
      throw error;
    } finally {
      active = false; dropAnswer();
      if (waiting && this.terminal.hostOf(terminalId) === hostId) this.terminal.answerAuthentication(terminalId, operation.id, waiting, null);
      clearInterval(leaseCheck);
      signal?.removeEventListener('abort', onAbort);
      unsubscribeAuth(); unsubscribeOutput();
      this.interactions.cancelForTerminal(terminalId);
    }
  }

  /** Backend-built su wrap. Normally one private input per operation; a
   * host-pinned publish pilot may supply credentials only for its exact current
   * operation and challenge, without changing transport or result attribution. */
  private async dispatchSuWrap(operation: Command, analysis: CommandAnalysis, fingerprint: string,
    signal: AbortSignal | undefined, options: ExecutionOptions | undefined, current: () => boolean): Promise<OperationResult> {
    const { hostId, terminalId, taskId, terminalGeneration } = operation.scope;
    const connectionGeneration = this.ssh.connectionGeneration(hostId);
    const body = analysis.calls[0]?.args[5];
    const newline = typeof body === 'string' ? body.indexOf('\n') : -1;
    // The suPtyCommand working-directory guard ends at the first newline (cwd
    // never carries control characters); the reviewed action follows it.
    const business = typeof body === 'string' && newline >= 0 ? body.slice(newline + 1) : undefined;
    if (!business) {
      this.terminal.suspend(terminalId);
      return { operationId: operation.id, status: 'failed', requiresUserAction: true, failureKind: 'unsupported', effects: 'none',
        stdoutTail: 'This authentication form requires manual takeover; no command was sent. Do not wrap it or switch tools to bypass this result.' };
    }
    const businessAnalysis = await this.analyzer.analyze(business);
    if (!current()) throw new Error('Operation authorization expired during analysis');
    const aptGate = inputPlan(businessAnalysis)?.aptInstall === true;
    const packageAuth = operation.publishRecipe ? this.publishCredentials?.enter(operation, connectionGeneration, current) : undefined;
    let active = true, interrupted = false;
    let waiting: string | undefined;
    let attempts = 0;
    const maxAttempts = packageAuth ? 1 : 3;
    const cancel = () => {
      if (!active || interrupted) return;
      interrupted = true;
      if (waiting && this.terminal.hostOf(terminalId) === hostId) this.terminal.answerAuthentication(terminalId, operation.id, waiting, null);
      waiting = undefined;
      this.interactions.cancelForTerminal(terminalId);
      if (this.terminal.isAgentOwner(terminalId)) this.terminal.suspend(terminalId);
      packageAuth?.complete(false);
    };
    const unsubscribeAuth = this.terminal.subscribeAuthentication(terminalId, (challenge) => {
      if (!active || interrupted) return;
      if (!challenge.prompt) {
        if (waiting === challenge.id) { waiting = undefined; this.interactions.cancelForTerminal(terminalId); }
        return;
      }
      if (!current() || waiting || ++attempts > maxAttempts) {
        this.terminal.answerAuthentication(terminalId, operation.id, challenge.id, null);
        cancel(); return;
      }
      waiting = challenge.id;
      const stillWaiting = () => active && !interrupted && waiting === challenge.id && current();
      const base = { taskId, operationId: operation.id, hostId, terminalId, terminalGeneration, connectionGeneration, recipient: 'su' as const };
      const isWaiting: InteractionSink['isWaiting'] = (request) => stillWaiting()
        && request.operationId === operation.id && request.connectionGeneration === connectionGeneration;
      // Clear waiting before injection: the transport may synchronously report
      // that the window closed in response to an accepted answer.
      const send = (answer: string) => {
        if (!stillWaiting()) return false;
        waiting = undefined;
        return this.terminal.answerAuthentication(terminalId, operation.id, challenge.id, answer);
      };
      const reused = packageAuth?.reuse(send);
      if (reused === 'sent') { this.onCredentialReuse?.(taskId, hostId, operation.id); return; }
      if (reused === 'refused') { cancel(); return; }
      const requestPassword = async () => {
        let allowReuse = false;
        if (packageAuth?.offerReuse) {
          const once = '仅本次输入', keep = '仅此工作包内复用输入';
          const consent = await this.interactions.request({ ...base, kind: 'confirmation', prompt: 'su 密码使用范围',
            reason: '已收到本次已审核操作的私有认证请求。可仅为当前两文件工作包在内存中保留本次输入，短期用于各自独立的认证；拒绝复用不影响逐次输入。', choices: [once, keep] },
          { isWaiting, deliver: async (request, choice) => {
            if (!isWaiting(request) || (choice !== once && choice !== keep)) return false;
            allowReuse = choice === keep;
            return packageAuth.choose(allowReuse);
          } });
          if (consent !== 'submitted' || !stillWaiting()) { cancel(); return; }
        }
        const goal = operation.scope.goal.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 160);
        const command = business.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 160);
        const status = await this.interactions.request({ ...base, kind: 'secret',
          prompt: attempts > 1 ? `su 再次请求认证（${attempts}/${maxAttempts}）` : 'su 身份验证',
          reason: `为了完成“${goal}”，本次已审核的 su 命令需要 root 密码，命令：${command || '（见审核卡片）'}。密码仅通过私有认证窗口发送，不进入命令输入、AI 上下文或日志；${allowReuse ? '短期只在当前工作包内复用，不自动重试。' : '不缓存此次输入。'}` },
        { isWaiting, deliver: async (request, answer) => {
          if (!isWaiting(request)) return false;
          const sent = send(answer);
          if (!sent || (packageAuth && !packageAuth.remember(answer))) { cancel(); return false; }
          return true;
        } });
        if (status !== 'submitted') cancel();
      };
      void requestPassword().catch(() => cancel());
    });
    let output = '';
    let confirmed = false;
    const unsubscribeOutput = this.terminal.subscribeData(terminalId, (data) => {
      output = (output + data).slice(-8192);
      if (!active || !aptGate || confirmed || !current()
        || !/Do you want to continue\?\s*\[Y\/n\]\s*$/u.test(output)) return;
      if (!aptHasNoRemovals(output)) {
        this.terminal.confirmInput(terminalId, operation.id, 'n\n'); cancel(); return;
      }
      confirmed = this.terminal.confirmInput(terminalId, operation.id, 'y\n');
      if (confirmed) this.onAutoConfirmation?.(taskId, hostId);
    });
    const leaseCheck = setInterval(() => { if (!current()) cancel(); }, 100);
    const onAbort = () => cancel();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await this.terminal.execute(operation, fingerprint, signal, options);
      packageAuth?.complete(verifiedPublishResult(operation, result));
      return result;
    } finally {
      active = false;
      packageAuth?.complete(false);
      if (waiting && this.terminal.hostOf(terminalId) === hostId) this.terminal.answerAuthentication(terminalId, operation.id, waiting, null);
      clearInterval(leaseCheck);
      signal?.removeEventListener('abort', onAbort);
      unsubscribeAuth(); unsubscribeOutput();
      this.interactions.cancelForTerminal(terminalId);
    }
  }
}
