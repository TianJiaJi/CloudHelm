/* global window */
// G4 cutover VM scenario driver (extends the G3 supplement harness):
// - crash + relaunch on the SAME CLOUDHELM_USER_DATA so SQLite sessions,
//   operation records and host trust survive an abrupt shutdown boundary;
// - a merged operation timeline across process generations (approvals and
//   input windows are never inherited across a crash, so per-generation
//   decision state is safe to rebuild);
// - transport handover derivation over the timeline: one handover = one
//   operation id observed dispatched; 'running' re-entered after a terminal
//   status is reported as a re-dispatch suspect (forbidden by G4 rules);
// - G4 artifact reset/probe over the out-of-band root SSH channel.
// Credentials arrive ONLY via environment variables in the calling script.
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DesktopProcess, withTimeout } from '../desktop-process.mjs';
import { quietElectron } from '../quiet-electron.mjs';
import { createDriver } from './g3-drive.mjs';
import { vmConnect } from './vm-ssh.mjs';

export { writeEvidence } from './g3-drive.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(rootDir, 'apps/desktop/package.json'));

/** G4 round artifacts on the VM; every round resets them first. */
export const G4_VM_ARTIFACTS = ['/tmp/g4-cap', '/tmp/g4-disp', '/tmp/g4-disp-copy',
  '/tmp/g4-lock', '/tmp/g4-lock-2', '/etc/g4-auth.conf'];

async function probePaths(session, paths) {
  const probe = {};
  for (const target of paths) {
    const run = await session.exec(`if [ -f ${target} ]; then printf 'present\\n'; sed -n 1p ${target}; wc -l < ${target}; sha256sum ${target} | cut -c1-16; else printf 'absent\\n'; fi`, 15_000);
    const lines = run.stdout.split('\n').map((line) => line.trim());
    probe[target] = lines[0] === 'present'
      ? { state: 'present', firstLine: lines[1] ?? '', lineCount: Number(lines[2]), sha16: lines[3] ?? '' }
      : { state: lines[0] === 'absent' ? 'absent' : `unexpected:${lines[0] ?? ''}` };
  }
  return probe;
}

/** Deterministic G4 artifact reset over the out-of-band root SSH channel. */
export async function vmResetCutover(vm, password) {
  const session = await vmConnect({ address: vm.address, port: vm.port, username: 'root', password });
  try {
    const actions = [];
    for (const target of G4_VM_ARTIFACTS) {
      const run = await session.exec(`rm -f ${target}`, 15_000);
      actions.push({ target, code: run.code });
    }
    return { actions, initial: await probePaths(session, G4_VM_ARTIFACTS) };
  } finally { await session.close(); }
}

/** Read-only out-of-band artifact state (presence/content/line count/hash). */
export async function vmProbeCutover(vm, password, paths = G4_VM_ARTIFACTS) {
  const session = await vmConnect({ address: vm.address, port: vm.port, username: 'root', password });
  try { return await probePaths(session, paths); } finally { await session.close(); }
}

/** One-shot out-of-band root command (process probes etc.); `command` never carries secrets. */
export async function vmExecCutover(vm, password, command, timeoutMs = 15_000) {
  const session = await vmConnect({ address: vm.address, port: vm.port, username: 'root', password });
  try {
    const run = await session.exec(command, timeoutMs);
    return { code: run.code, stdout: run.stdout.trim(), stderr: run.stderr.trim() };
  } finally { await session.close(); }
}

/** Backend-settled dispatch evidence: 'running' is a live sample, and
 * 'succeeded'/'unknown' always follow a dispatch (fast commands can settle
 * between two polls). 'failed' only counts when execution actually happened
 * (exit code recorded or effects beyond 'none'); 'not-dispatched'
 * settlements, denials and pre-dispatch blocks never reached the transport. */
export function isDispatchEvidence(entry) {
  return entry.status === 'running' || entry.status === 'succeeded' || entry.status === 'unknown'
    || (entry.status === 'failed' && entry.failureKind !== 'not-dispatched'
      && (entry.exitCode !== null || (entry.effects !== null && entry.effects !== 'none')));
}

/** Transport handover derivation over the merged operation timeline. A
 * handover is dispatch evidence: either a sampled 'running' status or the
 * backend-settled record itself (see isDispatchEvidence). 'running'
 * re-entered after a terminal status is reported as a re-dispatch suspect
 * (forbidden by G4 rules). */
export function deriveHandovers(timeline) {
  const sequences = new Map();
  for (const entry of timeline) {
    const seq = sequences.get(entry.id) ?? { id: entry.id, kind: entry.kind,
      readOnly: entry.readOnly === true, internal: entry.internal === true,
      preview: (entry.preview ?? '').slice(0, 200), statuses: [] };
    seq.statuses.push({ status: entry.status, at: entry.at, generation: entry.generation,
      dispatched: isDispatchEvidence(entry) });
    sequences.set(entry.id, seq);
  }
  const handovers = [];
  const reentrySuspects = [];
  for (const seq of sequences.values()) {
    const first = seq.statuses.find((item) => item.dispatched);
    if (!first) continue;
    handovers.push({ id: seq.id, kind: seq.kind, readOnly: seq.readOnly, internal: seq.internal,
      preview: seq.preview, firstRunningAt: first.at, generation: first.generation });
    let terminal = false;
    for (const item of seq.statuses) {
      if (['succeeded', 'failed', 'denied', 'unknown'].includes(item.status)) terminal = true;
      else if (item.status === 'running' && terminal) {
        reentrySuspects.push({ id: seq.id, at: item.at, generation: item.generation });
        terminal = false;
      }
    }
  }
  return { handovers, reentrySuspects };
}

/**
 * Owns one quiet-desktop session per process generation. relaunch() crashes
 * the current Electron (no app.quit — startup recovery must observe abrupt
 * shutdown) and starts a new one on the same isolated profile.
 */
export function createG4Driver(context) {
  const { desktop, appEnv, instances, output, secrets, redact, record,
    inputDecider = null, approvalDecider = null } = context;
  const executablePath = require('electron');
  const entry = path.join(desktop, 'out/main/index.js');
  const inners = [];
  let session = null;
  let inner = null;
  let generation = 0;
  let trackedTaskId = null;

  async function launch() {
    generation += 1;
    const application = await quietElectron.launch({ executablePath, args: [entry], env: appEnv, timeout: 60_000 });
    const owner = new DesktopProcess(application);
    instances.add(owner);
    await owner.capture();
    const page = await application.firstWindow({ timeout: 60_000 });
    await page.getByRole('textbox', { name: '给 AI 的消息' }).waitFor({ timeout: 60_000 });
    session = { application, page, owner };
    inner = createDriver({ page, application, output, secrets, redact, record, inputDecider, approvalDecider });
    inners.push(inner);
    record('g4-session-launched', { generation });
    return generation;
  }

  /** Abrupt crash + relaunch on the same profile (SQLite continuity). */
  async function relaunch() {
    if (!session) throw new Error('relaunch() requires an active session');
    record('g4-crash-start', { generation });
    await session.owner.crash();
    instances.delete(session.owner);
    record('g4-crash-done', { generation });
    session = null;
    inner = null;
    return launch();
  }

  const snapshot = async () => {
    const latest = await inner.snapshot();
    if (trackedTaskId) inner.trackOperations(latest, trackedTaskId);
    return latest;
  };

  async function waitForTask(taskId, timeoutMs = 30_000) {
    await withTimeout(async () => {
      while (!(await snapshot()).conversations.some((item) => item.id === taskId)) await delay(250);
    }, timeoutMs, '等待重启后任务恢复');
  }

  /** Reconnect the persisted host after a relaunch (no auto-reconnect assumed). */
  async function ensureHostConnected(hostId) {
    const statusBefore = (await snapshot()).hosts.find((item) => item.id === hostId)?.status ?? 'missing';
    if (statusBefore === 'connected') return { reconnected: false, statusBefore };
    await session.page.evaluate((id) => window.cloudhelm.connectHost(id), hostId);
    await withTimeout(async () => {
      while ((await snapshot()).hosts.find((item) => item.id === hostId)?.status !== 'connected') await delay(250);
    }, 45_000, '等待重启后 SSH 重连');
    return { reconnected: true, statusBefore };
  }

  /**
   * Drive with bounded budget-pause resumes: a 'paused' task is resumed up to
   * maxResumes times (the user side of the documented “处理后手动继续”);
   * every other stopOn status ends the phase.
   */
  async function driveWithResumes(taskId, { timeoutMs, onTick, maxResumes = 2,
    stopOn = ['answered', 'paused', 'failed', 'human-control', 'waiting-user'] }) {
    const phases = [];
    let remaining = maxResumes;
    for (;;) {
      const driven = await inner.drive(taskId, { timeoutMs, onTick, stopOn });
      phases.push({ taskStatus: driven.task?.status ?? 'timeout', timedOut: driven.timedOut === true, stoppedByTick: driven.stoppedByTick === true });
      if (driven.timedOut || driven.stoppedByTick || driven.task?.status !== 'paused' || remaining <= 0) return { driven, phases };
      remaining -= 1;
      record('budget-resume', { resumesLeft: remaining });
      await delay(2000);
      await session.page.evaluate((id) => window.cloudhelm.resumeConversation(id), taskId);
    }
  }

  function operationsTimeline() {
    const merged = [];
    for (let index = 0; index < inners.length; index += 1) {
      for (const entry of inners[index].operations) merged.push({ ...entry, generation: index + 1 });
    }
    return merged;
  }

  return {
    launch, relaunch, snapshot, waitForTask, ensureHostConnected, driveWithResumes, operationsTimeline,
    trackTask: (taskId) => { trackedTaskId = taskId; },
    setupModel: (profile) => inner.setupModel(profile),
    addHostAndConnect: (host) => inner.addHostAndConnect(host),
    selectConversation: (started) => inner.selectConversation(started),
    startTask: (hostId, message, model) => inner.startTask(hostId, message, model),
    agentAnswer: (latest, taskId) => inner.agentAnswer(latest, taskId),
    metrics: (latest, taskId, replayText) => inner.metrics(latest, taskId, replayText),
    collectReplay: () => inner.collectReplay(),
    shot: (name, timeoutMs) => inner.shot(name, timeoutMs),
    get page() { return session?.page ?? null; },
    get generation() { return generation; },
  };
}
