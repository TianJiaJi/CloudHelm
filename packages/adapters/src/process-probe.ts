import type { ShellProcFacts } from '@cloudhelm/core';

/** Read-only process fact probe (spec v1.3 §3.5): one fixed command, three
 * sections. Probe failure yields missing fields — it never means "dead". */

export interface ProcProbeExec {
  (command: string): Promise<{ exitCode: number; output: string }>;
}

const PROBE_BUDGET_MS = 1_000;

export function buildProcProbeCommand(pid: number): string {
  return `ps -o pcpu=,rss=,tty= -p ${pid}; echo ---; ps -o pid= --ppid ${pid} | wc -l; echo ---; (ss -tlnpH 2>/dev/null || netstat -tlnp 2>/dev/null) | grep 'pid=${pid},' || true`;
}

export function parseProcProbeOutput(pid: number, output: string): ShellProcFacts {
  const sections = output.split(/^---$/mu);
  const facts: ShellProcFacts = { pid };
  const ps = (sections[0] ?? '').trim();
  if (ps.length > 0) {
    facts.alive = true;
    const fields = ps.split(/\s+/u);
    const cpuPct = Number.parseFloat(fields[0] ?? '');
    if (Number.isFinite(cpuPct)) facts.cpuPct = cpuPct;
    const rssKb = Number.parseInt(fields[1] ?? '', 10);
    if (Number.isSafeInteger(rssKb) && rssKb >= 0) facts.memBytes = rssKb * 1024;
    const tty = fields.slice(2).join(' ');
    facts.hasTty = tty.length > 0 && tty !== '?';
  }
  const childRaw = (sections[1] ?? '').trim();
  const childCount = Number.parseInt(childRaw, 10);
  if (Number.isSafeInteger(childCount) && childCount >= 0 && childRaw.length > 0) facts.childCount = childCount;
  const listenSection = sections[2] ?? '';
  const ports: number[] = [];
  for (const line of listenSection.split('\n')) {
    const port = parseListenPort(line);
    if (port !== undefined && !ports.includes(port)) ports.push(port);
  }
  if (ports.length > 0) facts.listening = ports;
  return facts;
}

/** Local address sits in column 4 for both `ss -tlnpH` and `netstat -tlnp`. */
function parseListenPort(line: string): number | undefined {
  const token = line.trim().split(/\s+/u)[3];
  if (token === undefined) return undefined;
  const tail = token.slice(token.lastIndexOf(':') + 1);
  const port = Number.parseInt(tail, 10);
  return Number.isSafeInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

/** Runs the probe with a fixed budget; a slow or failing probe returns only
 * the pid — absence of `alive` is "unknown", never a verdict. */
export async function probeProcess(exec: ProcProbeExec, pid: number): Promise<ShellProcFacts> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { pid };
  const command = buildProcProbeCommand(pid);
  let settled = false;
  const attempt = exec(command).then((result) => {
    settled = true;
    return parseProcProbeOutput(pid, result.output);
  });
  const budget = new Promise<ShellProcFacts>((resolve) => {
    setTimeout(() => {
      if (!settled) resolve({ pid });
    }, PROBE_BUDGET_MS);
  });
  return Promise.race([attempt, budget]);
}
