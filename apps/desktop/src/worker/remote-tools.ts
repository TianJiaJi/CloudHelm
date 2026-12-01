import { FileEditService } from './file-edit-service.js';
import { controlledFileTools } from './controlled-file-tools.js';
import { createServiceTool } from './service-tool.js';
import { createRemoteFilePrepareTool } from './remote-file-prepare-tool.js';
import { createPublishPackageTool } from './publish-package-tool.js';
import { OutputRedactor, redactOutput, type BusinessTool } from '@cloudhelm/core';
import { Type, type Static } from 'typebox';
import type { SafetyGate } from '@cloudhelm/application';
import type { RemoteToolDependencies } from './remote-tool-dependencies.js';
import { AdjudicationSchema } from '@cloudhelm/contracts';
import { blockedOperationFeedback } from './operation-feedback.js';

export function createRemoteTools(deps: RemoteToolDependencies, gate: SafetyGate) {
    const files = deps.controlledFiles && deps.taskId ? new FileEditService(deps, gate) : undefined;
    const readParameters = Type.Object({ hostId: Type.String(), path: Type.String(), cwd: Type.Optional(Type.String()),
      maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1048576 })),
      privilege: Type.Optional(Type.Union([Type.Literal('current'), Type.Literal('root')])),
      adjudications: Type.Optional(Type.Array(AdjudicationSchema, { maxItems: 8 })) },  { additionalProperties: false });
    const readTool: BusinessTool<Static<typeof readParameters>> = {
      access: 'query', deferred: true, available: () => !!files || !!deps.readRemoteFile,
      name: 'read_remote_file', label: 'Read a bounded remote file for editing',
      description: 'Read bounded regular UTF-8 text, default 128 KiB, max 1 MiB. Current identity is default; explicit privilege=root uses the controlled driver, SafetyGate and private on-demand sudo authentication, and root is refused explicitly when that driver is absent. Complete safe source has a sha256 for prepare_remote_edit; truncated/redacted source grants no edit hash. Scope covers regular files only, with symlinks, directories, implicit identity switching and secret values kept out. A hash alone carries no commit authority.',
      parameters: readParameters, replay: 'never',
      execute: async (_id, params, signal) => {
        if (files && (params.privilege === 'root' || !deps.readRemoteFile)) return files.read(_id, params, signal);
        if (params.privilege === 'root') return blockedOperationFeedback(_id, 'file-transactions-unavailable', 'Controlled root reader is unavailable; no automatic fallback.', undefined, true);
        // Authorization denials must reach the audited reader too, not vanish here.
        if (!deps.readRemoteFile) return { content: [{ type: 'text' as const, text: 'Remote file reading is unavailable' }], details: undefined, isError: true };
        try {
          const snapshot = await deps.readRemoteFile(params.hostId, params.path, params.cwd, signal, params.maxBytes);
          const redactor = new OutputRedactor(1_048_576);
          const content = redactor.push(snapshot.content) + redactor.finish();
          const redacted = snapshot.redacted === true || content !== snapshot.content;
          // Masked text is an observation, not an editable complete source. Do not
          // supply its raw-file version token for a destructive whole-file overwrite.
          const details = { path: redactOutput(params.path), bytes: snapshot.bytes, truncated: snapshot.truncated, redacted,
            sha256: !snapshot.truncated && !redacted ? snapshot.sha256 ?? null : null,
            mode: (snapshot.mode & 0o7777).toString(8), uid: snapshot.uid, gid: snapshot.gid };
          return { content: [{ type: 'text' as const, text: `[Remote file ${JSON.stringify(details)}]\n${content}` }],
            details, structuredContent: { ...details, content } };
        } catch (error) {
          return { content: [{ type: 'text' as const, text: `Remote read failed: ${redactOutput(error instanceof Error ? error.message : String(error))}` }],
            details: undefined, isError: true };
        }
      }
    };
  const tools = [createServiceTool(deps, gate),
    readTool, createRemoteFilePrepareTool(deps, files), ...controlledFileTools(files),
    ...(deps.withPublishPackage ? [createPublishPackageTool(deps, gate)] : [])];
  // Pre-dispatch refusals create no operation record, so surface a fixed reason code
  // for diagnosis. The code is allowlisted; arguments and content never reach the log.
  return deps.refused ? (tools as BusinessTool<any>[]).map((item) => ({ ...item,
    execute: async (id: string, args: any, signal?: AbortSignal) => {
      const reply = await item.execute(id, args, signal);
      const code = (reply?.details as { code?: unknown } | undefined)?.code;
      if (reply?.isError) deps.refused!(item.name, typeof code === 'string' && /^[a-z0-9-]{1,64}$/u.test(code) ? code : 'tool-refused');
      return reply;
    } })) : tools;
}
