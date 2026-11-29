import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import { delegatedAnalysis, type ReserveModelAttempt } from '@cloudhelm/adapters';
import type { BusinessTool, SessionProfile } from '@cloudhelm/core';
import type { SubagentView } from '@cloudhelm/contracts';
import { hasJournalCredentials } from './journal-secrets.js';

const parameters = Type.Object({ title: Type.String({ minLength: 1, maxLength: 60 }),
  question: Type.String({ minLength: 1, maxLength: 3600 }) }, { additionalProperties: false });
interface Job { controller: AbortController; view: SubagentView }
interface Grant { inputId: string; used: number; calls: Set<string> }

export class SubagentTool {
  private grant?: Grant;
  private readonly jobs = new Map<string, Job>();
  constructor(private readonly config: {
    taskId: string;
    assertActive(): void;
    generation(): string;
    profile(): SessionProfile;
    reserve: ReserveModelAttempt;
    publish(view: SubagentView): void;
    analyze?: typeof delegatedAnalysis;
  }) {}

  select(inputId: string): void {
    if (this.grant?.inputId === inputId) return;
    this.reset();
    this.grant = { inputId, used: 0, calls: new Set() };
  }

  available(): boolean { return !!this.grant && this.grant.used < 2; }

  stop(id: string): void {
    const job = this.jobs.get(id);
    if (!job || job.view.status !== 'running') return;
    job.controller.abort(); this.finish(job, 'stopped');
  }

  reset(): void {
    this.grant = undefined;
    for (const id of this.jobs.keys()) this.stop(id);
  }

  tool(): BusinessTool<{ title: string; question: string }> {
    return { name: 'delegate_analysis', label: 'Delegate an independent analysis', parameters, available: () => this.available(),
      replay: 'never', description: 'Use only for independent analysis that helps the current task, such as competing explanations or checking a plan. No tools, no host access, no private data or raw diagnostics. Provide a narrow question and only the public or carefully summarized facts needed to answer it. Do not delegate simple tasks, changes, approvals or decisions that require missing evidence. At most two delegations per user input, one bounded request each (about 35 seconds, no retry) on the current model. The result is advice, not execution evidence.',
      execute: async (callId, input, outerSignal) => {
        this.config.assertActive(); outerSignal?.throwIfAborted();
        const grant = this.grant;
        if (!grant || grant.used >= 2 || !callId || grant.calls.has(callId)) throw new Error('当前分析轮不可委派，或已达到两次上限');
        const title = input.title.trim(), question = input.question.trim();
        if (!title || !question || title.length > 60 || new TextEncoder().encode(question).byteLength > 6000
          || /[\u0000-\u001f\u007f]/u.test(title) || hasJournalCredentials(`${title}\n${question}`)) throw new Error('子代理问题无效或包含敏感信息');
        const profile = this.config.profile();
        const binding = this.config.generation();
        const job: Job = { controller: new AbortController(), view: { id: randomUUID(), taskId: this.config.taskId, inputId: grant.inputId,
          title, startedAt: Date.now(), status: 'running' } };
        grant.used++; grant.calls.add(callId);
        this.jobs.set(job.view.id, job);
        const deadline = AbortSignal.timeout(35_000);
        const signal = AbortSignal.any([job.controller.signal, deadline, ...(outerSignal ? [outerSignal] : [])]);
        const assert = () => {
          signal.throwIfAborted(); this.config.assertActive();
          const now = this.config.profile();
          if (this.grant !== grant || binding !== this.config.generation() || now.provider !== profile.provider || now.modelId !== profile.modelId
            || now.apiKey !== profile.apiKey || now.baseUrl !== profile.baseUrl || now.credentialRevision !== profile.credentialRevision)
            throw new Error('子代理授权已失效');
        };
        try {
          this.config.publish({ ...job.view }); assert();
          const text = await (this.config.analyze ?? delegatedAnalysis)(profile, question, signal, assert, this.config.reserve);
          assert();
          this.finish(job, 'completed', text);
          return { content: [{ type: 'text', text: `子代理分析（不构成证据或授权）：\n${text}` }], details: undefined };
        } catch {
          this.finish(job, deadline.aborted ? 'failed' : signal.aborted ? 'stopped' : 'failed');
          return { content: [{ type: 'text', text: '子代理未提供可用结论；未自动重试。请自行继续或说明限制。' }], details: undefined, isError: true };
        } finally { this.jobs.delete(job.view.id); }
      } };
  }

  private finish(job: Job, status: Exclude<SubagentView['status'], 'running' | 'interrupted'>, result?: string): void {
    if (job.view.status !== 'running') return;
    job.view = { ...job.view, status, finishedAt: Date.now(), ...(result && { result }) };
    this.config.publish({ ...job.view });
  }
}
