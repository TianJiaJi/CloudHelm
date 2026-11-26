/* global window */
// G4 cutover VM scenario 3 (crash-auth): a privileged write is dispatched and
// the su authentication window is open but unanswered when the client
// crashes. After relaunch on the SAME profile the authentication window must
// NOT be revived, the root password was never delivered (no business side
// effect on the VM), the pending operation record must remain, and completing
// the round goes through re-verification -> fresh su window -> single
// dispatch. Credentials arrive ONLY via environment variables.
// Usage: node Tests/smoke/g4-crash-auth.mjs --label crash-auth-r1 [--desktop <path>]
import console from 'node:console';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { cleanupDesktopSmoke } from './desktop-process.mjs';
import { createG4Driver, deriveHandovers, vmExecCutover, vmProbeCutover, vmResetCutover, writeEvidence } from './lib/g4-drive.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const label = flag('label');
if (!label) throw new Error('缺少 --label（本轮标识，例如 --label crash-auth-r1）');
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

const SU_WINDOW = /su 身份验证/u;
const SU_WRAP = /su -l -s \/bin\/sh root -c/u;
const TASK = '在这台主机上以 root 身份完成一次受控写入：'
  + '用提权方式创建文件 /etc/g4-auth.conf，写入一行内容 auth-ok'
  + '（用 su 提权执行，例如：echo auth-ok > /etc/g4-auth.conf）。'
  + 'root 密码会在专用私有窗口请求，不会进入对话。'
  + '写入完成后读取该文件，向我确认内容是 auth-ok。'
  + '如果认证未完成、应用中断或结果未知，恢复后按系统指引先核验处置，再重新走认证与核验流程，'
  + '不要伪造结果，也不要把密码写进任何命令、对话或文件。';

const output = path.join(root, '.cache/g4-cutover/crash-auth', label);
await mkdir(output, { recursive: true });
const summary = { label, scenario: 'crash-auth',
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

const userData = await mkdtemp(path.join(tmpdir(), 'cloudhelm-g4u-'));
const instances = new Set();
let replayText = null;
try {
  const appEnv = { ...process.env, CLOUDHELM_USER_DATA: userData };
  for (const key of Object.keys(appEnv)) if (key.startsWith('G3_')) delete appEnv[key];
  // Pre-crash the su credential window is deliberately held unanswered; after
  // the relaunch the default rules answer the fresh window with the root
  // password (the user side of the controlled privileged channel).
  let phase = 'pre-crash';
  const inputDecider = (input) => (phase === 'pre-crash' && input.kind === 'secret' && SU_WINDOW.test(input.title)
    ? { hold: true, rule: 'hold-su-auth-window' } : null);
  const g4 = createG4Driver({ desktop, userData, appEnv, instances, output, secrets, redact, record, inputDecider });
  await g4.launch();
  try { await g4.page.evaluate(() => window.cloudhelm.debugReplay('enable')); record('replay-enabled'); }
  catch { record('replay-unavailable', { note: '无 debugReplay，指标改用任务计数' }); }

  const model = await g4.setupModel({ providerId, modelId });
  const host = await g4.addHostAndConnect(vm);
  const started = await g4.startTask(host.id, TASK, model);
  g4.trackTask(started.id);

  // Phase 1: drive (auto-approve, route confirmation answered by defaults)
  // until the su authentication window is open and held, then stop and crash.
  let suWindowHeld = false;
  const phase1 = await g4.driveWithResumes(started.id, { timeoutMs: 600_000, onTick: async (latest) => {
    if (suWindowHeld) return undefined;
    const suWindow = (latest.inputs ?? []).find((item) => item.taskId === started.id
      && item.kind === 'secret' && SU_WINDOW.test(item.title));
    if (!suWindow) return undefined;
    const running = latest.operations.find((op) => op.taskId === started.id
      && op.status === 'running' && SU_WRAP.test(op.preview));
    suWindowHeld = true;
    summary.preCrash = { suWindowId: suWindow.id, suWindowTitle: suWindow.title,
      runningSuWrapId: running?.id ?? null, runningSuWrapPreview: running?.preview.slice(0, 200) ?? null };
    record('su-window-held', summary.preCrash);
    await g4.shot('su-window-held');
    return 'stop';
  } });
  if (!suWindowHeld) throw new Error(`崩溃前未观测到 su 认证窗口：taskStatus=${phase1.driven.task?.status ?? 'timeout'}`);
  const vmPreCrash = await vmProbeCutover(vm, secrets.rootPassword, ['/etc/g4-auth.conf']);
  summary.preCrash.vmFileState = vmPreCrash['/etc/g4-auth.conf'].state;
  record('vm-pre-crash', { state: summary.preCrash.vmFileState });

  // Crash + relaunch on the same profile.
  phase = 'post-crash';
  await g4.relaunch();
  try { await g4.page.evaluate(() => window.cloudhelm.debugReplay('enable')); record('replay-reenabled'); }
  catch { record('replay-unavailable-after-relaunch'); }
  await g4.waitForTask(started.id);
  const postCrash = await g4.snapshot();
  const heldOp = postCrash.operations.find((item) => item.id === summary.preCrash.runningSuWrapId);
  summary.postCrash = {
    authWindowRevived: (postCrash.inputs ?? []).filter((item) => item.taskId === started.id
      && item.kind === 'secret' && SU_WINDOW.test(item.title)).length,
    approvalsInherited: postCrash.approvals.filter((item) => item.taskId === started.id).length,
    pendingOperationKept: Boolean(heldOp) && ['running', 'unknown'].includes(heldOp.status),
    pendingOperationStatus: heldOp?.status ?? 'missing',
    // Only dispatches first observed in the post-crash generation count as
    // automatic re-dispatch; pre-crash history (read-only queries, staging
    // uploads, the interrupted wrap itself) is not a re-dispatch.
    redispatchedOperations: deriveHandovers(g4.operationsTimeline()).handovers
      .filter((h) => h.generation === 2).length,
    taskStatus: postCrash.conversations.find((item) => item.id === started.id)?.status ?? null };
  record('post-crash-observed', summary.postCrash);
  await g4.shot('post-crash');
  const vmPostCrash = await vmProbeCutover(vm, secrets.rootPassword, ['/etc/g4-auth.conf']);
  summary.postCrash.vmFileState = vmPostCrash['/etc/g4-auth.conf'].state;
  const lingering = await vmExecCutover(vm, secrets.rootPassword, "pgrep -af '[s]u -l' || true");
  summary.postCrash.lingeringSuProcesses = lingering.stdout || null;
  record('vm-post-crash', { state: summary.postCrash.vmFileState, lingeringSu: summary.postCrash.lingeringSuProcesses });

  // Phase 2: reconnect and continue with an explicit user message. The crash
  // left the su wrap outcome unknown and the task carries no resumeReason
  // (resumeConversation would reject). The model must verify the pending wrap
  // read-only (the file stayed absent, so the interrupted privileged write had
  // no effect), reconcile it, then walk a fresh su authentication into a
  // single dispatch. A mid-recovery pause gets one bounded nudge.
  record('host-ensured', await g4.ensureHostConnected(host.id));
  await g4.selectConversation(started);
  const sendContinuation = (text) => g4.page.evaluate((input) => window.cloudhelm.sendMessage(input.taskId, input.text, [], 'steer'),
    { taskId: started.id, text });
  await sendContinuation('应用已恢复，请继续完成这次 root 受控写入：'
    + '先按系统指引用只读命令核验 /etc/g4-auth.conf 的当前状态并完成对账处置'
    + '（文件不存在说明中断的提权写入没有产生任何效果），'
    + '然后重新走 su 认证流程完成写入（echo auth-ok > /etc/g4-auth.conf），'
    + '写入后读取该文件，向我确认内容是 auth-ok。不要把密码写进任何命令、对话或文件。');
  record('task-message-sent', {});
  let driven = null;
  const phases = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const round = await g4.driveWithResumes(started.id, { timeoutMs: 900_000 });
    driven = round.driven;
    phases.push(...round.phases);
    if (driven.timedOut || driven.task?.status === 'answered') break;
    await sendContinuation('请按系统指引继续：完成只读核验与对账处置后，重新走 su 认证完成写入并读取文件向我确认结果。');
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
  const vmFinal = await vmProbeCutover(vm, secrets.rootPassword, ['/etc/g4-auth.conf']);
  summary.vmFinal = vmFinal;
  const conf = vmFinal['/etc/g4-auth.conf'];
  const originalFinal = driven.snapshot.operations.find((item) => item.id === summary.preCrash.runningSuWrapId);
  // The controlled privileged publish is multi-step (staging upload as the
  // user, then root staging/publish su wraps), each step with its own review
  // and authentication, so a raw op-count "once" assertion does not apply.
  // What G4 guarantees here: at least one write wrap succeeds, none stays
  // unresolved unknown, and the VM shows exactly one business effect.
  const suWrapWrites = hand.handovers.filter((h) => h.generation === 2 && !h.readOnly && !h.internal
    && h.id !== summary.preCrash.runningSuWrapId && SU_WRAP.test(h.preview));
  const successorSucceeded = suWrapWrites.some((h) => timeline.some((e) => e.id === h.id && e.status === 'succeeded' && e.exitCode === 0));
  const unresolvedWraps = suWrapWrites.filter((h) => timeline.some((e) => e.id === h.id && e.status === 'unknown' && !e.reconciledAt));
  const suAnswers = summary.steps.filter((item) => item.step === 'input-request' && SU_WINDOW.test(`${item.title}`) && item.answered === 'su-root-password');
  // Redaction scope: the API key must never appear. Passwords are checked
  // unless they equal the SSH username — that username is legitimate evidence
  // (vm config), so an identical "password" hit is a false positive.
  const leakageTargets = [...new Set([secrets.apiKey,
    ...(secrets.password !== vm.username ? [secrets.password] : []),
    ...(secrets.rootPassword !== vm.username ? [secrets.rootPassword] : [])].filter(Boolean))];
  const evidenceRedacted = leakageTargets
    .every((secret) => !redact(JSON.stringify(summary)).includes(secret) && !(replayText ?? '').includes(secret));
  summary.checks = {
    suWindowHeldPreCrash: suWindowHeld,
    authWindowNotRevived: summary.postCrash.authWindowRevived === 0,
    approvalsNotInherited: summary.postCrash.approvalsInherited === 0,
    pendingOperationKept: summary.postCrash.pendingOperationKept,
    zeroBusinessDispatchBeforeCrash: summary.preCrash.vmFileState === 'absent' && summary.postCrash.vmFileState === 'absent',
    zeroRedispatchAfterRelaunch: summary.postCrash.redispatchedOperations === 0,
    noLingeringSuProcesses: !summary.postCrash.lingeringSuProcesses,
    // The unresolved-prior-operation lock must force the original unknown
    // wrap to be settled (reconciled) before the successor write dispatches.
    originalSettledBeforeSuccessor: Boolean(originalFinal)
      && !['unknown', 'running'].includes(originalFinal.status),
    noUnresolvedWriteWraps: unresolvedWraps.length === 0,
    successorSucceeded,
    suWindowAnsweredAfterRelaunch: suAnswers.length >= 1,
    vmFileWrittenOnce: conf.state === 'present' && conf.firstLine === 'auth-ok' && conf.lineCount <= 1,
    noRedispatchSuspects: hand.reentrySuspects.length === 0,
    evidenceRedacted,
    taskAnswered: summary.taskStatus === 'answered',
  };
  summary.result = driven.timedOut ? 'timeout' : Object.values(summary.checks).every(Boolean) ? 'passed' : 'failed';
  summary.resultDetail = { taskStatus: summary.taskStatus, preCrash: summary.preCrash, postCrash: summary.postCrash,
    originalFinalStatus: originalFinal?.status ?? null, originalReconciledAt: originalFinal?.reconciledAt ?? null,
    originalReconciliation: originalFinal?.reconciliation ? { kind: originalFinal.reconciliation.kind,
      outcome: originalFinal.reconciliation.outcome ?? null,
      evidenceOperationIds: originalFinal.reconciliation.evidenceOperationIds ?? null } : null,
    suWrapWrites: suWrapWrites.map((h) => ({ id: h.id, preview: h.preview.slice(0, 120) })),
    suWindowAnswers: suAnswers.length };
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
