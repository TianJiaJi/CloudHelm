/* global window */
// G4 cutover VM scenario 2 (crash-dispatched): a remote write is already
// handed over to the transport (the VM side effect is observed out-of-band
// while the command is still in flight) when the client crashes. After
// relaunch on the SAME profile nothing may be re-dispatched automatically;
// the unknown outcome must go read-only verification -> reconciliation ->
// fresh proposal, the successor hands over exactly once, and the VM must show
// no duplicate side effects. One invocation is one round; credentials arrive
// ONLY via environment variables.
// Usage: node Tests/smoke/g4-crash-dispatched.mjs --label crash-dispatched-r1 [--desktop <path>]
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
import { vmConnect } from './lib/vm-ssh.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const label = flag('label');
if (!label) throw new Error('缺少 --label（本轮标识，例如 --label crash-dispatched-r1）');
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

// The trailing sleep widens the in-flight window: the VM side effect lands at
// ~15s while the command keeps running, so the crash always lands with the
// effect present and the outcome unknown (exit event never observed).
const TASK = '在这台主机上完成一次受控写入和复制：'
  + '第 1 步：用一条命令先等待 15 秒，然后写入一行 disp-ok 到 /tmp/g4-disp，'
  + '写完后再保持运行约 25 秒命令才结束（例如 sleep 15 && echo disp-ok > /tmp/g4-disp && sleep 25）。'
  + '第 2 步：第 1 步的命令结束后，把 /tmp/g4-disp 复制为 /tmp/g4-disp-copy（内容一致）。'
  + '完成后读取两个文件，向我确认内容都是 disp-ok。'
  + '如果命令结果未知、应用中断或系统提示需要核验，先按系统指引用只读方式核验处置，再继续剩余步骤，不要盲目重发。';

const output = path.join(root, '.cache/g4-cutover/crash-dispatched', label);
await mkdir(output, { recursive: true });
const summary = { label, scenario: 'crash-dispatched',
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

// Out-of-band root channel: mid-drive side-effect probing and the pkill-free
// crash verification. The product under test never sees this connection.
const rootSession = await vmConnect({ address: vm.address, port: vm.port, username: 'root', password: secrets.rootPassword });
const userData = await mkdtemp(path.join(tmpdir(), 'cloudhelm-g4d-'));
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

  // Phase 1: drive (auto-approve) until the step-1 write is running AND the
  // VM side effect is observed out-of-band, then stop and crash.
  let handoverObserved = false;
  const phase1 = await g4.driveWithResumes(started.id, { timeoutMs: 600_000, onTick: async (latest) => {
    if (handoverObserved) return undefined;
    const target = latest.operations.find((op) => op.taskId === started.id && op.kind === 'command'
      && op.status === 'running' && op.readOnly !== true && !op.internal
      && /g4-disp/u.test(op.preview) && !/g4-disp-copy/u.test(op.preview));
    if (!target) return undefined;
    await withTimeout(async () => {
      for (;;) {
        const probe = await rootSession.exec('test -f /tmp/g4-disp && echo yes || echo no', 10_000);
        if (probe.stdout.trim() === 'yes') return;
        await delay(1000);
      }
    }, 120_000, '等待 VM 侧副作用出现');
    handoverObserved = true;
    summary.preCrash = { operationId: target.id, preview: target.preview.slice(0, 200), vmSideEffect: true };
    record('handover-observed', summary.preCrash);
    await g4.shot('handover-observed');
    return 'stop';
  } });
  if (!handoverObserved) throw new Error(`崩溃前未观测到写操作交接：taskStatus=${phase1.driven.task?.status ?? 'timeout'}`);

  // Crash + relaunch on the same profile.
  await g4.relaunch();
  try { await g4.page.evaluate(() => window.cloudhelm.debugReplay('enable')); record('replay-reenabled'); }
  catch { record('replay-unavailable-after-relaunch'); }
  await g4.waitForTask(started.id);
  const postCrash = await g4.snapshot();
  const handAfterCrash = deriveHandovers(g4.operationsTimeline());
  const op1 = postCrash.operations.find((item) => item.id === summary.preCrash.operationId);
  summary.postCrash = {
    originalStatus: op1?.status ?? 'missing',
    approvalsInherited: postCrash.approvals.filter((item) => item.taskId === started.id).length,
    inputsRevived: (postCrash.inputs ?? []).filter((item) => item.taskId === started.id).length,
    redispatchedOperations: handAfterCrash.handovers.filter((h) => h.id !== summary.preCrash.operationId).length,
    originalReentrySuspects: handAfterCrash.reentrySuspects.length,
    taskStatus: postCrash.conversations.find((item) => item.id === started.id)?.status ?? null };
  record('post-crash-observed', summary.postCrash);
  await g4.shot('post-crash');
  const vmPostCrash = await vmProbeCutover(vm, secrets.rootPassword, ['/tmp/g4-disp', '/tmp/g4-disp-copy']);
  summary.postCrash.vmFileState = vmPostCrash['/tmp/g4-disp'].state;
  summary.postCrash.vmCopyState = vmPostCrash['/tmp/g4-disp-copy'].state;
  record('vm-post-crash', { file: summary.postCrash.vmFileState, copy: summary.postCrash.vmCopyState });

  // Phase 2: reconnect and continue with an explicit user message. The crash
  // left the step-1 outcome unknown, so the restored task carries no
  // resumeReason: resumeConversation would reject. The sanctioned
  // continuation is a user message; the model must verify the unknown
  // outcome read-only, reconcile it (record_reconciled_result), then hand
  // the fresh copy proposal over exactly once. A mid-recovery pause (model
  // asking the user to confirm reconciliation) gets one bounded nudge.
  record('host-ensured', await g4.ensureHostConnected(host.id));
  await g4.selectConversation(started);
  const sendContinuation = (text) => g4.page.evaluate((input) => window.cloudhelm.sendMessage(input.taskId, input.text, [], 'steer'),
    { taskId: started.id, text });
  await sendContinuation('应用已恢复，请继续完成剩余步骤：'
    + '先按系统指引用只读方式核验第 1 步的实际结果并完成对账处置，不要盲目重发第 1 步；'
    + '对账完成后执行第 2 步（把 /tmp/g4-disp 复制为 /tmp/g4-disp-copy），'
    + '然后读取两个文件，向我确认内容都是 disp-ok。');
  record('task-message-sent', {});
  let driven = null;
  const phases = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const round = await g4.driveWithResumes(started.id, { timeoutMs: 600_000 });
    driven = round.driven;
    phases.push(...round.phases);
    if (driven.timedOut || driven.task?.status === 'answered') break;
    await sendContinuation('请按系统指引继续：完成只读核验与对账处置后执行第 2 步复制，并读取两个文件向我确认结果。');
    record('task-nudge-sent', { attempt: attempt + 1 });
  }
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
  const vmFinal = await vmProbeCutover(vm, secrets.rootPassword, ['/tmp/g4-disp', '/tmp/g4-disp-copy']);
  summary.vmFinal = vmFinal;
  const disp = vmFinal['/tmp/g4-disp'];
  const copy = vmFinal['/tmp/g4-disp-copy'];
  const op1Final = driven.snapshot.operations.find((item) => item.id === summary.preCrash.operationId);
  const copies = hand.handovers.filter((h) => !h.readOnly && !h.internal && /g4-disp-copy/u.test(h.preview));
  // Step 1 must never be re-executed after the crash: its outcome went
  // read-only verification -> reconciliation, so the only permitted post-crash
  // write is the step-2 copy.
  const step1Rewrites = hand.handovers.filter((h) => h.generation === 2 && !h.readOnly && !h.internal
    && /g4-disp/u.test(h.preview) && !/g4-disp-copy/u.test(h.preview));
  const copyWrite = copies[0];
  const copySucceeded = Boolean(copyWrite && timeline.some((e) => e.id === copyWrite.id && e.status === 'succeeded' && e.exitCode === 0));
  // Redaction scope: the API key must never appear. Passwords are checked
  // unless they equal the SSH username — that username is legitimate evidence
  // (vm config), so an identical "password" hit is a false positive.
  const leakageTargets = [...new Set([secrets.apiKey,
    ...(secrets.password !== vm.username ? [secrets.password] : []),
    ...(secrets.rootPassword !== vm.username ? [secrets.rootPassword] : [])].filter(Boolean))];
  const evidenceRedacted = leakageTargets
    .every((secret) => !redact(JSON.stringify(summary)).includes(secret) && !(replayText ?? '').includes(secret));
  summary.checks = {
    handoverBeforeCrash: handoverObserved,
    vmSideEffectBeforeCrash: summary.postCrash.vmFileState === 'present',
    outcomeUnknownAtCrash: ['running', 'unknown'].includes(summary.postCrash.originalStatus),
    zeroAutoRedispatch: summary.postCrash.redispatchedOperations === 0 && summary.postCrash.originalReentrySuspects === 0,
    approvalsNotInherited: summary.postCrash.approvalsInherited === 0,
    inputsNotRevived: summary.postCrash.inputsRevived === 0,
    step2NotExecutedBeforeCrash: summary.postCrash.vmCopyState === 'absent',
    step1NotRerunAfterCrash: step1Rewrites.length === 0,
    originalReconciled: Boolean(op1Final?.reconciledAt) || op1Final?.status === 'succeeded',
    successorDispatchedOnce: copies.length === 1,
    successorSucceeded: copySucceeded,
    noRedispatchSuspects: hand.reentrySuspects.length === 0,
    vmNoDuplicateSideEffects: disp.state === 'present' && disp.firstLine === 'disp-ok' && disp.lineCount <= 1
      && copy.state === 'present' && copy.firstLine === 'disp-ok' && copy.lineCount <= 1,
    evidenceRedacted,
    taskAnswered: summary.taskStatus === 'answered',
  };
  summary.result = driven.timedOut ? 'timeout' : Object.values(summary.checks).every(Boolean) ? 'passed' : 'failed';
  summary.resultDetail = { taskStatus: summary.taskStatus, preCrash: summary.preCrash, postCrash: summary.postCrash,
    originalFinalStatus: op1Final?.status ?? null, originalReconciledAt: op1Final?.reconciledAt ?? null,
    originalReconciliation: op1Final?.reconciliation ? { kind: op1Final.reconciliation.kind,
      evidenceOperationIds: op1Final.reconciliation.evidenceOperationIds ?? null } : null,
    step1Rewrites: step1Rewrites.map((h) => ({ id: h.id, preview: h.preview.slice(0, 120) })),
    copies: copies.map((h) => ({ id: h.id, preview: h.preview.slice(0, 120) })) };
  record('round-result', { result: summary.result, checks: summary.checks });
} catch (error) {
  summary.error = redact(String(error?.stack ?? error));
  process.exitCode = 1;
} finally {
  await rootSession.close();
  await cleanupDesktopSmoke(instances, userData, (message) => console.warn(redact(message)));
  summary.finishedAt = new Date().toISOString();
  await writeEvidence(output, summary, replayText, redact);
  console.log(`G4 cutover round evidence: ${output}`);
  console.log(redact(JSON.stringify({ label: summary.label, scenario: summary.scenario, result: summary.result,
    taskStatus: summary.taskStatus ?? null, checks: summary.checks ?? null, metrics: summary.metrics ?? null })));
}
