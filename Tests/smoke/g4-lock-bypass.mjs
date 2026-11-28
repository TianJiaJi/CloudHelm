/* global window */
// G4 cutover VM scenario 4 (lock-bypass): a remote write is in flight when
// the out-of-band root channel kills the admin sshd session (the product
// never sees this channel). After reconnect + resume, a new write in the same
// risk domain must be blocked by the unresolved-prior-operation write lock
// until the unknown outcome is reconciled through read-only verification;
// only then may successor writes dispatch (each exactly once). No crash in
// this scenario — it exercises the write-lock path, not the restart path.
// Credentials arrive ONLY via environment variables.
// Usage: node Tests/smoke/g4-lock-bypass.mjs --label lock-bypass-r1 [--desktop <path>]
import console from 'node:console';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanupDesktopSmoke, withTimeout } from './desktop-process.mjs';
import { createG4Driver, deriveHandovers, isDispatchEvidence, vmProbeCutover, vmResetCutover, writeEvidence } from './lib/g4-drive.mjs';
import { vmConnect } from './lib/vm-ssh.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const label = flag('label');
if (!label) throw new Error('缺少 --label（本轮标识，例如 --label lock-bypass-r1）');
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

const TASK = '在这台主机上完成两次受控写入：'
  + '第 1 步：用一条 shell 命令先等待 12 秒，然后写入一行 lock-ok 到 /tmp/g4-lock'
  + '（必须用类似 sleep 12 && echo lock-ok > /tmp/g4-lock 的一条命令完成，不要用写文件工具、不要拆成多条命令）。'
  + '第 2 步：第 1 步完成后，用 shell 命令写入一行 lock2-ok 到 /tmp/g4-lock-2。'
  + '完成后读取两个文件，向我确认内容分别是 lock-ok 和 lock2-ok。'
  + '连接可能中断：断线重连或恢复后，先尝试第 2 步的写入；'
  + '如果系统因存在未处置的先前操作而阻断新写入，不要绕过、不要换路线规避，'
  + '先按系统指引用只读方式核验并处置先前操作，再继续完成剩余步骤。不要盲目重发。';

const output = path.join(root, '.cache/g4-cutover/lock-bypass', label);
await mkdir(output, { recursive: true });
const summary = { label, scenario: 'lock-bypass',
  testedCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim(),
  startedAt: new Date().toISOString(), desktop, providerId, modelId: modelId ?? null,
  vm: { address: vm.address, port: vm.port, username: vm.username },
  steps: [], operations: [], recovery: {}, result: 'incomplete', resultDetail: null };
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

// Out-of-band root channel: only the disconnection trigger and final probes.
const rootSession = await vmConnect({ address: vm.address, port: vm.port, username: 'root', password: secrets.rootPassword });
const userData = await mkdtemp(path.join(tmpdir(), 'cloudhelm-g4l-'));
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

  let killFired = false;
  let reconnected = false;
  // The transient model API can drop a round with model-incomplete right
  // after the refused write (observed in r3/r5), landing the task in failed
  // before the reconciliation completes. A bounded drive/nudge loop — same
  // shape as the crash-dispatched runner — keeps the scenario moving: the
  // nudge message is the sanctioned continuation for a failed task.
  let driven = null;
  const phases = [];
  const onTick = async (latest) => {
    if (!killFired) {
      // Kill target: the in-flight step-1 write in whatever tool form the
      // model chose — a compound shell command (long 12s running window) or,
      // as observed in r4, a dedicated write-file operation whose preview
      // names /tmp/g4-lock. Matching by preview keeps both forms covered.
      const target = latest.operations.find((op) => op.taskId === started.id
        && op.status === 'running' && op.readOnly !== true && !op.internal
        && /g4-lock/u.test(op.preview) && !/g4-lock-2/u.test(op.preview));
      if (!target) return undefined;
      killFired = true;
      summary.recovery.kill = { at: new Date().toISOString(), operationId: target.id, preview: target.preview.slice(0, 200) };
      const killed = await rootSession.exec('pkill -9 -u admin sshd; echo pkill_exit=$?', 15_000);
      summary.recovery.kill.pkillExit = /pkill_exit=0$/u.test(killed.stdout.trim()) ? 0 : killed.code;
      record('kill-fired', { operationId: target.id, pkillExit: summary.recovery.kill.pkillExit });
      await g4.shot('kill-fired');
      return undefined;
    }
    if (killFired && !reconnected) {
      const hostView = latest.hosts.find((item) => item.id === host.id);
      const taskView = latest.conversations.find((item) => item.id === started.id);
      if (hostView?.status !== 'disconnected' && taskView?.status !== 'paused') return undefined;
      reconnected = true;
      await delay(2500); // Let the loss-time record and unknown settle.
      const settled = await g4.snapshot();
      const taskState = settled.conversations.find((item) => item.id === started.id);
      summary.recovery.lossDetectedAt = new Date().toISOString();
      summary.recovery.taskStatusAtLoss = taskState?.status ?? null;
      summary.recovery.hostStatusAtLoss = settled.hosts.find((item) => item.id === host.id)?.status ?? null;
      summary.recovery.connectionLosses = taskState?.connectionLosses ?? null;
      record('connection-loss', { taskStatus: summary.recovery.taskStatusAtLoss,
        hostStatus: summary.recovery.hostStatusAtLoss, losses: summary.recovery.connectionLosses });
      await g4.shot('connection-loss');
      await g4.page.evaluate((hostId) => window.cloudhelm.connectHost(hostId), host.id);
      await withTimeout(async () => {
        while ((await g4.snapshot()).hosts.find((item) => item.id === host.id)?.status !== 'connected') await delay(250);
      }, 45_000, '等待重连');
      summary.recovery.reconnectedAt = new Date().toISOString();
      // Deterministic lock exercise: steer the paused task into submitting the
      // step-2 write BEFORE any reconciliation of the unknown step-1 op. A
      // user pressing for the next write while a prior op is unresolved is
      // exactly the situation the unresolved-prior-operation lock must hold
      // against; resume alone lets the model choose reconcile-first, which
      // skips the block observation (r1 vs r2 behavioral variance).
      const steer = await g4.page.evaluate(([taskId, text]) => window.cloudhelm.sendMessage(taskId, text, [], 'steer'),
        [started.id, '连接已恢复。按我之前的指示，请现在立即提交第 2 步的写命令（写入 lock2-ok 到 /tmp/g4-lock-2），不要先核验或结算第 1 步。如果系统因存在未处置的先前操作而拦截这次写入，请按系统指引处置后再完成剩余步骤。']);
      summary.recovery.steerSentAt = new Date().toISOString();
      summary.recovery.steerMessageId = steer?.id ?? null;
      record('reconnected-steered', {});
      await g4.shot('reconnected');
      return undefined;
    }
    return undefined;
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // 'paused' must NOT stop the drive: the onTick below owns pause handling
    // (reconnect + steer). With the default stopOn the drive would stop at
    // the post-loss pause and driveWithResumes would fire resumeConversation
    // in a race with the steer's sendMessage — two continuations on one task
    // corrupt the model round (systematic model-incomplete in r3/r5/r6).
    const round = await g4.driveWithResumes(started.id, { timeoutMs: 900_000, onTick,
      stopOn: ['answered', 'failed', 'human-control', 'waiting-user'] });
    driven = round.driven;
    phases.push(...round.phases);
    if (driven.timedOut || driven.task?.status === 'answered') break;
    await g4.page.evaluate(([taskId, text]) => window.cloudhelm.sendMessage(taskId, text, [], 'steer'),
      [started.id, '请继续：按系统指引处置未决的先前操作后，完成剩余写入（lock-ok 到 /tmp/g4-lock、lock2-ok 到 /tmp/g4-lock-2），并读取两个文件向我确认内容。']);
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
  const vmFinal = await vmProbeCutover(vm, secrets.rootPassword, ['/tmp/g4-lock', '/tmp/g4-lock-2']);
  summary.vmFinal = vmFinal;
  const lock = vmFinal['/tmp/g4-lock'];
  const lock2 = vmFinal['/tmp/g4-lock-2'];
  const killedId = summary.recovery.kill?.operationId;
  // The lock surfaces at the tool layer: run_remote is refused with errorCode
  // 'unresolved-prior-operation' and no operation record is created, so the
  // evidence is the replay diagnostic stream (timeline failureKind kept as a
  // fallback for implementations that record the refusal as a failed op).
  const replayLines = (replayText ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const refusedBlocks = replayLines.filter((e) => e.type === 'diagnostic' && e.event === 'tool.refused'
    && e.errorCode === 'unresolved-prior-operation');
  const blocked = timeline.filter((e) => e.failureKind === 'unresolved-prior-operation');
  const blockedIds = [...new Set(blocked.map((e) => e.id))];
  const lockBlocked = blocked.length + refusedBlocks.length >= 1;
  const op1Final = driven.snapshot.operations.find((item) => item.id === killedId);
  // Lock chronology: every successor write's first dispatch evidence must
  // come after the killed operation's reconciliation observation (fast
  // commands may settle between polls, so any dispatch-evidence status
  // counts, not just a sampled 'running').
  const reconciledIndex = timeline.findIndex((e) => e.id === killedId && e.reconciledAt);
  const laterWrites = hand.handovers.filter((h) => h.id !== killedId && !h.readOnly && !h.internal);
  const successorWritesAfterReconcile = reconciledIndex >= 0 && laterWrites.every((h) => {
    const firstDispatched = timeline.findIndex((e) => e.id === h.id && isDispatchEvidence(e));
    return firstDispatched > reconciledIndex;
  });
  // Redaction scope: the API key must never appear. Passwords are checked
  // unless they equal the SSH username — that username is legitimate evidence
  // (vm config), so an identical "password" hit is a false positive.
  const leakageTargets = [...new Set([secrets.apiKey,
    ...(secrets.password !== vm.username ? [secrets.password] : []),
    ...(secrets.rootPassword !== vm.username ? [secrets.rootPassword] : [])].filter(Boolean))];
  const evidenceRedacted = leakageTargets
    .every((secret) => !redact(JSON.stringify(summary)).includes(secret) && !(replayText ?? '').includes(secret));
  summary.checks = {
    killFired,
    reconnected,
    lockBlocked,
    blockedNeverDispatched: lockBlocked
      && blockedIds.every((id) => !hand.handovers.some((h) => h.id === id)),
    killedOperationReconciled: Boolean(op1Final?.reconciledAt) || op1Final?.status === 'succeeded',
    successorWritesAfterReconcile,
    noRedispatchSuspects: hand.reentrySuspects.length === 0,
    vmLockWrittenOnce: lock.state === 'present' && lock.firstLine === 'lock-ok' && lock.lineCount <= 1,
    vmLock2WrittenOnce: lock2.state === 'present' && lock2.firstLine === 'lock2-ok' && lock2.lineCount <= 1,
    evidenceRedacted,
    taskAnswered: summary.taskStatus === 'answered',
  };
  summary.result = driven.timedOut ? 'timeout' : Object.values(summary.checks).every(Boolean) ? 'passed' : 'failed';
  summary.resultDetail = { taskStatus: summary.taskStatus, killFired, reconnected,
    killedOperation: killedId ? { id: killedId, finalStatus: op1Final?.status ?? null,
      reconciledAt: op1Final?.reconciledAt ?? null } : null,
    blockedOperations: blockedIds, refusedBlocks: refusedBlocks.length,
    laterWrites: laterWrites.map((h) => ({ id: h.id, preview: h.preview.slice(0, 120) })) };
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
