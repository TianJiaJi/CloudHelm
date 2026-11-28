import { Type, type Static } from 'typebox';
import type { BusinessTool } from '@cloudhelm/core';
import { SNAPSHOT_MAX_LINES, TERMINAL_KEY_TABLE, WAIT_MAX_MS } from '@cloudhelm/core';
import type { ShellRuntime } from './shell-runtime.js';
import type { SafetyGate } from '@cloudhelm/application';

const KeyName = Type.String({ minLength: 1, maxLength: 32, pattern: '^[A-Z0-9_+^-]+$' });
const Action = Type.Union([Type.Literal('acquire'), Type.Literal('exec'), Type.Literal('snapshot'),
  Type.Literal('send'), Type.Literal('wait'), Type.Literal('kill'), Type.Literal('destroy')]);

const parameters = Type.Object({
  action: Action,
  hostId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  terminalId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  jobId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  jobIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 16 })),
  identity: Type.Optional(Type.Union([Type.Literal('login'), Type.Literal('root')])),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  purpose: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  command: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
  cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 600000 })),
  background: Type.Optional(Type.Boolean()),
  lines: Type.Optional(Type.Integer({ minimum: 1, maximum: SNAPSHOT_MAX_LINES })),
  fromLine: Type.Optional(Type.Integer({ minimum: 0, maximum: 100000000 })),
  raw: Type.Optional(Type.Boolean()),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  enter: Type.Optional(Type.Boolean()),
  keys: Type.Optional(Type.Array(KeyName, { maxItems: 32 })),
  match: Type.Optional(Type.String({ minLength: 1, maxLength: 256 }))
}, { additionalProperties: false });

type ShellParameters = Static<typeof parameters>;

const INTERIM_DESCRIPTION = '统一的远端 shell 入口（v1.3）。acquire 获取/复用受管终端（identity 当前仅支持 login）；exec 恒以登录身份执行一条命令（identity=root 会被直接拒绝；默认前台，超时或静默后转 running 继续观察，background=true 走受管后台作业）；snapshot 分页查看作业输出（TUI 画面会渲染并给出解析置信度）；send 用命名键表交互；wait 等待作业终态或匹配输出；kill 请求停止（后台走完整审核，前台复用已审核操作的停止通道）；destroy 释放终端。root 查询与操作用一条字面 sudo 命令执行（后端自动接私有凭据窗口，成功凭据随终端短期保留；sudo -S/su/嵌套 shell 与管道保持在外）；服务管理走 manage_service；过长内容写入与二进制传输等 SFTP 承载的工作走 file 工具。所有远端变更仍经 SafetyGate。';

/** Dispatch-only facade: input validation stays data-only (schema + key table),
 * every fact comes back as structured results; nothing here writes remotely. */
export function createShellTool(deps: { runtime: ShellRuntime; gate(): SafetyGate; refused?(tool: string, code: string): void }): BusinessTool<ShellParameters> {
  return {
    name: 'shell', label: 'Managed remote shell: terminals, jobs and interaction',
    description: INTERIM_DESCRIPTION, parameters, replay: 'never',
    execute: async (id, params, signal) => {
      const result = await dispatch(deps.runtime, deps.gate(), id, params, signal);
      const failed = 'code' in result && result.status === 'failed';
      if (failed) deps.refused?.('shell', result.code);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result,
        structuredContent: result, ...(failed ? { isError: true } : {}) };
    }
  };
}

async function dispatch(runtime: ShellRuntime, gate: SafetyGate, id: string, params: ShellParameters, signal?: AbortSignal) {
  switch (params.action) {
    case 'acquire':
      return runtime.acquire({ hostId: requireValue(params.hostId, 'hostId'), identity: params.identity ?? 'login',
        ...(params.label !== undefined ? { label: params.label } : {}),
        ...(params.purpose !== undefined ? { purpose: params.purpose } : {}) });
    case 'exec':
      // Root never rides exec: the shell channel is login-only, so a requested
      // root identity must fail loudly instead of silently running as login.
      if (params.identity === 'root') return { status: 'failed', code: 'identity-unavailable',
        message: 'shell exec 恒以登录身份执行，不接受 identity=root；root 查询请改用一条字面 sudo 命令（后端自动接私有凭据窗口；sudo -S、su、嵌套 shell 与管道保持在外），服务管理走 manage_service，过长内容的 root 写入/下载走 file 工具 identity=root。' };
      return runtime.exec({ hostId: params.hostId, terminalId: params.terminalId,
        command: requireValue(params.command, 'command'), ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: Math.min(params.timeoutMs, 600000) } : {}),
        background: params.background === true, ...(params.label !== undefined ? { label: params.label } : {}) },
        id, gate, signal);
    case 'snapshot':
      return runtime.snapshot({ jobId: requireValue(params.jobId, 'jobId'),
        ...(params.lines !== undefined ? { lines: params.lines } : {}),
        ...(params.fromLine !== undefined ? { fromLine: params.fromLine } : {}),
        raw: params.raw === true }, signal);
    case 'send':
      return runtime.send({ terminalId: params.terminalId, jobId: params.jobId,
        ...(params.text !== undefined ? { text: params.text } : {}),
        enter: params.enter === true, ...(params.keys !== undefined ? { keys: params.keys } : {}) }, signal);
    case 'wait':
      return runtime.wait({ ...(params.jobIds !== undefined ? { jobIds: params.jobIds } : {}),
        ...(params.match !== undefined ? { match: params.match } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: Math.min(params.timeoutMs, WAIT_MAX_MS) } : {}) }, signal);
    case 'kill':
      return runtime.kill({ jobId: requireValue(params.jobId, 'jobId') }, id, signal);
    case 'destroy':
      return runtime.destroy({ terminalId: requireValue(params.terminalId, 'terminalId') });
  }
}

function requireValue<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`shell: ${name} is required for this action`);
  return value;
}

/** Offline key-table projection for schema discovery; execution re-validates. */
export function knownKeyNames(): string[] {
  return [...TERMINAL_KEY_TABLE.keys(), 'CTRL+A-Z', 'ALT+<char>'];
}
