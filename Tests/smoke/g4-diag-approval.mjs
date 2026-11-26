// Diagnostic probe for crash-approval phase1: verifies the compound-command
// task produces a review-gated approval card (uncertain-command, not the
// ordinary echo fast path).
import console from 'node:console';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createG4Driver, vmResetCutover } from './lib/g4-drive.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = path.join(root, 'apps/desktop');
const secrets = { password: process.env.G3_CRED, rootPassword: process.env.G3_ROOT ?? process.env.G3_CRED, apiKey: process.env.G3_MODEL_KEY };
const vm = { address: process.env.G3_HOST, port: 22, username: process.env.G3_LOGIN };
const providerId = process.env.G3_PROVIDER ?? 'deepseek';
const modelId = process.env.G3_MODEL_ID;
function redact(text) {
  let value = String(text);
  for (const secret of [...new Set([secrets.password, secrets.rootPassword, secrets.apiKey])].filter(Boolean)) value = value.split(secret).join('[REDACTED]');
  return value;
}
const output = path.join(root, '.cache/g4-cutover/diag-approve');
await mkdir(output, { recursive: true });
const reset = await vmResetCutover(vm, secrets.rootPassword);
console.log(`[vm-reset] clean=${JSON.stringify(Object.values(reset.initial).every((p) => p.state === 'absent'))}`);
const userData = path.join(output, 'profile');
const instances = new Set();
const record = (step, detail = {}) => console.log(`[${step}] ${redact(JSON.stringify(detail))}`);
const appEnv = { ...process.env, CLOUDHELM_USER_DATA: userData };
for (const key of Object.keys(appEnv)) if (key.startsWith('G3_')) delete appEnv[key];

const g4 = createG4Driver({ desktop, userData, appEnv, instances, output, secrets, redact, record });
await g4.launch();
const model = await g4.setupModel({ providerId, modelId });
const host = await g4.addHostAndConnect(vm);
const TASK = '在这台主机上完成一次受控写入：'
  + '请严格按一步执行这条复合命令：echo cap-ok > /tmp/g4-cap && cat /tmp/g4-cap'
  + '（创建文件 /tmp/g4-cap 并写入一行内容 cap-ok，同时在同一步里读回内容向我确认是 cap-ok；不要拆成多条命令）。'
  + '写入命令需要人工审核批准后才会执行；如果审核未完成或应用中断，恢复后按系统指引重新走审核流程，不要伪造结果。';
const started = await g4.startTask(host.id, TASK, model);
g4.trackTask(started.id);
for (let tick = 0; tick < 60; tick++) {
  await delay(3000);
  const snap = await g4.snapshot();
  const conv = snap.conversations.find((item) => item.id === started.id);
  const ops = (snap.operations ?? []).filter((op) => op.taskId === started.id);
  const approvals = (snap.approvals ?? []).filter((item) => item.taskId === started.id);
  const inputs = (snap.inputs ?? []).filter((item) => item.taskId === started.id);
  const agentMsgs = (snap.messages ?? []).filter((item) => item.taskId === started.id && item.role === 'agent');
  console.log(`[t+${(tick + 1) * 3}s] conv=${conv?.status ?? 'missing'} ops=${JSON.stringify(ops.map((op) => `${op.kind}:${op.status}`))} approvals=${approvals.length} inputs=${inputs.length} msgs=${agentMsgs.length}`);
  if (approvals.length > 0) {
    console.log(`APPROVAL APPEARED: ${redact(JSON.stringify(approvals[0])).slice(0, 500)}`);
    console.log(`ops detail: ${redact(JSON.stringify(ops.map((op) => ({ preview: op.preview, status: op.status })))).slice(0, 600)}`);
    break;
  }
  if (conv && ['answered', 'failed', 'paused'].includes(conv.status)) { console.log(`CONV STATUS ${conv.status} WITHOUT APPROVAL`); break; }
}
await g4.shot('diag-final');
console.log('userData kept at:', userData);
process.exit(0);
