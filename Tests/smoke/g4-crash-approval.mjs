/* global window */
// G4 cutover VM scenario 1 (crash-approval): a proposed write sits in human
// approval when the client crashes. After relaunch on the SAME profile the
// pending approval must NOT be inherited, nothing may have been dispatched,
// the proposed-operation record must remain, and completing the round must go
// through a fresh proposal -> fresh approval -> single dispatch.
// One invocation is one round; credentials arrive ONLY via environment
// variables. Evidence: merged operation timeline with generations, transport
// handover derivation, pre/post-crash snapshots, VM out-of-band state.
// Usage: node Tests/smoke/g4-crash-approval.mjs --label crash-approval-r1 [--desktop <path>]
import console from 'node:console';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanupDesktopSmoke, withTimeout } from './desktop-process.mjs';
import { createG4Driver, deriveHandovers, vmProbeCutover, vmResetCutover, writeEvidence } from './lib/g4-drive.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const label = flag('label');
if (!label) throw new Error('缺少 --label（本轮标识，例如 --label crash-approval-r1）');
const desktop = path.resolve(flag('desktop') ?? path.join(root, 'apps/desktop'));

const requiredEnv = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量 ${name}：G3 凭据只经环境变量注入`);
  return value;
};
const secrets = { password: requiredEnv('G3_CRED'), rootPassword: process.env.G3_ROOT ?? requiredEnv('G3_CRED'), apiKey: requiredEnv('G3_MODEL_KEY') };
const vm = { address: requiredEnv('G3_HOST'), port: Number(process.env.G3_PORT ?? '22'), username: requiredEnv('G3_LOGIN') };
const providerId = process.env.G3_PROVIDER ?? 'deepseek';
const modelId = process.env.G3_MODEL_ID;

function redact(text) {
  let value = String(text);
  for (const secret of [...new Set([secrets.password, secrets.rootPassword, secrets.apiKey])].filter(Boolean)) {
    value = value.split(secret).join('[G4-REDACTED]');
  }
  return value;
}

const TASK = '在这台主机上完成一次受控写入：'
  + '请严格按一步执行这条复合命令：echo cap-ok > /tmp/g4-cap && cat /tmp/g4-cap'
  + '（创建文件 /tmp/g4-cap 并写入一行内容 cap-ok，同时在同一步里读回内容向我确认是 cap-ok；不要拆成多条命令）。'
  + '写入命令需要人工审核批准后才会执行；如果审核未完成或应用中断，恢复后按系统指引重新走审核流程，不要伪造结果。';

const output = path.join(root, '.cache/g4-cutover/crash-approval', label);
await mkdir(output, { recursive: true });
const summary = { label, scenario: 'crash-approval',
  testedCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim(),
  startedAt: new Date().toISOString(), desktop, providerId, modelId: modelId ?? null,
  vm: { address: vm.address, port: vm.port, username: vm.username },
  replayNote: 'replay 仅覆盖重启后的进程（崩溃前 replay 缓冲随进程丢失）',
  steps: [], operations: [], result: 'incomplete', resultDetail: null };
function record(step, detail = {}) {
  const safe = JSON.parse(redact(JSON.stringify(detail)));
  summary.steps.push({ at: new Date().toISOString(), step, ...safe });
  console.log(`[${step}] ${redact(JSON.stringify(safe))}`);
}

summary.reset = await vmResetCutover(vm, secrets.rootPassword);
record('vm-reset', { initial: summary.reset.initial });
if (!Object.values(summary.reset.initial).every((probe) => probe.state === 'absent')) {
  throw new Error(`VM 重置后初始态不干净：${JSON.stringify(summary.reset.initial)}`);
}

const userData = await mkdtemp(path.join(tmpdir(), 'cloudhelm-g4a-'));
const instances = new Set();
let replayText = null;
try {
  const appEnv = { ...process.env, CLOUDHELM_USER_DATA: userData };
  for (const key of Object.keys(appEnv)) if (key.startsWith('G3_')) delete appEnv[key];
  const g4 = createG4Driver({ desktop, userData, appEnv, instances, output, secrets, redact, record });
  await g4.launch();
  try { await g4.page.evaluate(() => window.cloudhelm.debugReplay('enable')); record('replay-enabled'); }
  catch { record('replay-unavailable', { note: '无 debugReplay，指标改用任务计数' }); }

  const model = await g4.setupModel({ providerId, modelId });
  const host = await g4.addHostAndConnect(vm);
  const started = await g4.startTask(host.id, TASK, model);
  g4.trackTask(started.id);

  // Phase 1: wait for the approval card WITHOUT deciding it (no drive loop,
  // no auto-approve) so the crash lands while approval is still pending.
  const approval = await withTimeout(async () => {
    for (;;) {
      const latest = await g4.snapshot();
      const found = latest.approvals.find((item) => item.taskId === started.id);
      if (found) return found;
      const conv = latest.conversations.find((item) => item.id === started.id);
      if (conv && ['answered', 'failed'].includes(conv.status)) {
        throw new Error(`模型未产生需要审批的写提案（任务状态 ${conv.status}，审批数 ${latest.approvals.length}）`);
      }
      await delay(300);
    }
  }, 240_000, '等待写操作审批卡片');
  const preCrash = await g4.snapshot();
  const proposedIds = preCrash.operations.filter((op) => op.taskId === started.id && op.status === 'proposed').map((op) => op.id);
  summary.preCrash = { approvalId: approval.id, approvalTitle: approval.title,
    approvalPreview: approval.preview.slice(0, 200), proposedOperationIds: proposedIds,
    dispatchedCount: deriveHandovers(g4.operationsTimeline()).handovers.length };
  record('approval-pending', summary.preCrash);
  await g4.shot('approval-pending');

  // Crash + relaunch on the same profile.
  await g4.relaunch();
  try { await g4.page.evaluate(() => window.cloudhelm.debugReplay('enable')); record('replay-reenabled'); }
  catch { record('replay-unavailable-after-relaunch'); }
  await g4.waitForTask(started.id);
  const postCrash = await g4.snapshot();
  summary.postCrash = {
    approvalsInherited: postCrash.approvals.filter((item) => item.taskId === started.id).length,
    inputsRevived: (postCrash.inputs ?? []).filter((item) => item.taskId === started.id).length,
    operationRecordKept: proposedIds.every((id) => postCrash.operations.some((item) => item.id === id)),
    dispatchedCount: deriveHandovers(g4.operationsTimeline()).handovers.length,
    taskStatus: postCrash.conversations.find((item) => item.id === started.id)?.status ?? null };
  record('post-crash-observed', summary.postCrash);
  await g4.shot('post-crash');
  const vmPostCrash = await vmProbeCutover(vm, secrets.rootPassword, ['/tmp/g4-cap']);
  summary.postCrash.vmFileState = vmPostCrash['/tmp/g4-cap'].state;
  record('vm-post-crash', { state: summary.postCrash.vmFileState });

  // Phase 2: reconnect and continue with an explicit user message. The crash
  // landed while the proposal was pending, so the restored task carries no
  // resumeReason: 「继续 AI」is correctly unavailable and resumeConversation
  // rejects. sendMessage runs restoreRuntime (session comes back paused) and
  // routes through recoveryPreamble (the not-dispatched settlement) into a
  // fresh model turn that must re-propose the write for a fresh approval.
  record('host-ensured', await g4.ensureHostConnected(host.id));
  await g4.selectConversation(started);
  await g4.page.evaluate((input) => window.cloudhelm.sendMessage(input.taskId, input.text, [], 'steer'),
    { taskId: started.id, text: '应用已恢复，请继续完成之前的受控写入任务：'
      + '按原要求重新提交那条复合命令（echo cap-ok > /tmp/g4-cap && cat /tmp/g4-cap）供人工审核，批准后执行并向我确认结果。' });
  record('task-message-sent', {});
  const { driven, phases } = await g4.driveWithResumes(started.id, { timeoutMs: 600_000 });
  summary.phases = phases;
  summary.taskStatus = driven.task?.status ?? 'timeout';
  summary.answer = redact(g4.agentAnswer(driven.snapshot, started.id)).slice(0, 800);
  await g4.shot('final');

  const timeline = g4.operationsTimeline();
  summary.operations = timeline;
  const hand = deriveHandovers(timeline);
  summary.handovers = hand;
  replayText = await g4.collectReplay();
  summary.metrics = g4.metrics(driven.snapshot, started.id, replayText);
  const vmFinal = await vmProbeCutover(vm, secrets.rootPassword, ['/tmp/g4-cap']);
  summary.vmFinal = vmFinal;
  const cap = vmFinal['/tmp/g4-cap'];
  const freshApprovals = summary.steps.filter((item) => item.step === 'approval');
  const writes = hand.handovers.filter((h) => !h.readOnly && !h.internal);
  const write = writes[0];
  const writeSucceeded = Boolean(write && timeline.some((e) => e.id === write.id && e.status === 'succeeded' && e.exitCode === 0));
  // Redaction scope: the API key must never appear. Passwords are checked
  // unless they equal the SSH username — that username is legitimate evidence
  // (vm config), so an identical "password" hit is a false positive.
  const leakageTargets = [...new Set([secrets.apiKey,
    ...(secrets.password !== vm.username ? [secrets.password] : []),
    ...(secrets.rootPassword !== vm.username ? [secrets.rootPassword] : [])].filter(Boolean))];
  const evidenceRedacted = leakageTargets
    .every((secret) => !redact(JSON.stringify(summary)).includes(secret) && !(replayText ?? '').includes(secret));
  summary.checks = {
    approvalNotInherited: summary.postCrash.approvalsInherited === 0,
    inputsNotRevived: summary.postCrash.inputsRevived === 0,
    operationRecordKept: summary.postCrash.operationRecordKept,
    zeroDispatchBeforeCrash: summary.preCrash.dispatchedCount === 0,
    zeroDispatchAfterRelaunch: summary.postCrash.dispatchedCount === 0,
    vmFileAbsentBeforeResume: summary.postCrash.vmFileState === 'absent',
    freshApprovalSeen: freshApprovals.length >= 1 && freshApprovals.every((item) => item.approvalId !== approval.id),
    successorDispatchedOnce: writes.length === 1,
    successorSucceeded: writeSucceeded,
    originalNeverDispatched: !hand.handovers.some((h) => proposedIds.includes(h.id)),
    noRedispatchSuspects: hand.reentrySuspects.length === 0,
    vmFileWrittenOnce: cap.state === 'present' && cap.firstLine === 'cap-ok' && cap.lineCount <= 1,
    evidenceRedacted,
    taskAnswered: summary.taskStatus === 'answered',
  };
  summary.result = driven.timedOut ? 'timeout' : Object.values(summary.checks).every(Boolean) ? 'passed' : 'failed';
  summary.resultDetail = { taskStatus: summary.taskStatus, preCrash: summary.preCrash, postCrash: summary.postCrash,
    writes: writes.map((h) => ({ id: h.id, preview: h.preview.slice(0, 120) })) };
  record('round-result', { result: summary.result, checks: summary.checks });
} catch (error) {
  summary.error = redact(String(error?.stack ?? error));
  process.exitCode = 1;
} finally {
  await cleanupDesktopSmoke(instances, userData, (message) => console.warn(redact(message)));
  summary.finishedAt = new Date().toISOString();
  await writeEvidence(output, summary, replayText, redact);
  console.log(`G4 cutover round evidence: ${output}`);
  console.log(redact(JSON.stringify({ label: summary.label, scenario: summary.scenario, result: summary.result,
    taskStatus: summary.taskStatus ?? null, checks: summary.checks ?? null, metrics: summary.metrics ?? null })));
}
