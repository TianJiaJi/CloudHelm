import { randomUUID } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { redactOutput, type BusinessTool } from '@cloudhelm/core';
import type { SafetyGate } from '@cloudhelm/application';
import type { PublishPackageView } from '@cloudhelm/contracts';
import type { RemoteToolDependencies } from './remote-tool-dependencies.js';
import { blockedOperationFeedback } from './operation-feedback.js';
import { executePreparedPublish, preparePublishFile, PublishFileSchema, type PreparedPublishFile } from './publish-file-tool.js';

// DeepSeek rejects draft-04 tuple syntax (items: [a, b] + additionalItems), so
// the two-file package is typed as a fixed-length array of publish-file schemas.
const parameters = Type.Object({ hostId: Type.String(), files: Type.Array(PublishFileSchema, { minItems: 2, maxItems: 2 }) }, { additionalProperties: false });

export function createPublishPackageTool(deps: RemoteToolDependencies, gate: SafetyGate): BusinessTool<Static<typeof parameters>> {
  return {
    name: 'publish_remote_file_package', label: 'Review and publish two new remote files', replay: 'never',
    description: 'Review a frozen two-file create-only publish on one authorized host, then run each step through ordinary review and separate su authentication. No overwrite, rollback or replay. Non-secret UTF-8 only.',
    parameters,
    execute: async (id, input, abort) => {
      const fail = (code: string, text: string) => blockedOperationFeedback(id, code, text);
      const host = deps.hosts.find((entry) => entry.id === input.hostId);
      if (!host || !deps.withPublishPackage || !deps.elevationBinding)
        return fail('publish-package-unavailable', '工作包无法绑定到获准主机与有效控制状态。未执行。');
      if (!Array.isArray(input.files) || input.files.length !== 2)
        return fail('invalid-publish-package', '工作包必须恰好包含两项新建文件。未执行。');
      const files: PreparedPublishFile[] = [];
      for (const request of input.files) {
        const prepared = preparePublishFile(id, request);
        if (!prepared.ok) return prepared.feedback;
        files.push(prepared.file);
      }
      const [first, second] = files as [PreparedPublishFile, PreparedPublishFile];
      if (first.recipe.targetPath === second.recipe.targetPath)
        return fail('duplicate-publish-target', '工作包目标路径不能重复。未执行。');
      const plan: PublishPackageView = Object.freeze({ id: randomUUID(), files: Object.freeze(files.map((file) => Object.freeze({
        path: file.recipe.targetPath, sha256: file.recipe.contentSha256, bytes: file.recipe.contentBytes,
        owner: file.recipe.owner, mode: file.recipe.mode,
        operationIds: Object.freeze([file.stagingId, file.candidateId, file.commitId] as const)
      }))) });
      const signal = abort ?? new AbortController().signal;
      const binding = deps.elevationBinding(host);
      if (binding === undefined || signal.aborted) return fail('publish-package-unavailable', '工作包的主机绑定不可用。未执行。');
      return deps.withPublishPackage(host, plan, signal, async (lifetime) => {
        const current = () => !lifetime.aborted && deps.elevationBinding?.(host) === binding;
        let terminal: string | undefined;
        let generation: number | undefined;
        const boundDeps: RemoteToolDependencies = { ...deps, ensureTerminal: async (hostId) => {
          if (!current() || hostId !== host.id) throw new Error('Publish package scope changed');
          if (terminal === undefined) {
            terminal = await deps.ensureTerminal(hostId);
            generation = deps.scope(host, terminal, '/').terminalGeneration;
          }
          if (!current() || deps.scope(host, terminal, '/').terminalGeneration !== generation)
            throw new Error('Publish package terminal changed');
          return terminal;
        } };
        const completed: string[] = [];
        for (const file of files) {
          if (!current()) return fail('publish-package-invalidated', `工作包已停止，已核实发布 ${completed.length} 项。剩余项未发送；不要重放。`);
          const outcome = await executePreparedPublish(boundDeps, gate, id, host, file, lifetime);
          if (outcome.isError || outcome.result?.status !== 'succeeded') return { ...outcome, isError: true, content: [...outcome.content,
            { type: 'text', text: `工作包已停止，已核实发布 ${completed.length} 项；后续项未派发，不会回滚或重发。` }] };
          completed.push(redactOutput(file.recipe.targetPath));
        }
        return { isError: false, details: { packageId: plan.id, completed }, content: [
          { type: 'text', text: `两项已分别发布并核验：${completed.join('、')}。工作包 ${plan.id}。` }] };
      });
    }
  };
}
