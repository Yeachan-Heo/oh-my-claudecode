/**
 * Wayfinder map ingestion (spec #51, ticket T-B).
 *
 * The single module that talks to the tracker for map-driven ralph runs. Every
 * read funnels through here; the decision logic lives in the pure enumerator
 * (map-frontier). A future non-GitHub tracker would replace this module and
 * nothing else.
 *
 * Reads use the `gh` CLI — the same mechanism the factory chain's tracker
 * writeback already uses — and are injectable so the module is testable without
 * a network.
 */

import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { readdirSync, readFileSync, writeFileSync } from 'fs';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../platform/index.js';
import {
  enumerateFrontier,
  WAYFINDER_AWAITING_HUMAN_LABEL,
  type Frontier,
  type FrontierTicket,
  type TicketRecord,
} from './map-frontier.js';

export interface GhRunnerOptions {
  timeoutMs?: number;
}

export interface GhRunner {
  (args: string[], options?: GhRunnerOptions): { status: number | null; stdout: string; stderr: string };
}

/** @internal Exposed for tests. */
export const TRACKED_IDENTITY_SCRIPT = [
  "const fs = require('fs');",
  "const { spawnSync } = require('child_process');",
  "const [pidArg, pidFile, tmpArg] = process.argv.slice(1);",
  "const pid = Number(pidArg);",
  "const token = process.env.OMC_FLEET_GH_TOKEN || null;",
  "function startIdentity() {",
  "  const platform = process.env.OMC_FLEET_GH_TEST_PLATFORM || process.platform;",
  "  try {",
  "    if (platform === 'linux') {",
  "      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');",
  "      const closeParen = stat.lastIndexOf(')');",
  "      if (closeParen === -1) return null;",
  "      const startTime = parseInt(stat.substring(closeParen + 2).split(' ')[19] || '', 10);",
  "      return Number.isNaN(startTime) ? null : String(startTime);",
  "    }",
  "    if (platform === 'darwin') {",
  "      const r = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 2000, windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });",
  "      if (r.status !== 0 || !r.stdout) return null;",
  "      const time = new Date(r.stdout.trim() + ' UTC').getTime();",
  "      return Number.isNaN(time) ? null : String(time);",
  "    }",
  "    if (platform === 'win32') {",
  "      const cmd = '$p = Get-Process -Id ' + pid + ' -ErrorAction Stop; if ($p -and $p.StartTime) { $p.StartTime.ToUniversalTime().Ticks }';",
  "      const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', timeout: 3000, windowsHide: true });",
  "      if (r.status !== 0 || !r.stdout) return null;",
  "      const m = r.stdout.trim().match(/^(\\d+)$/);",
  "      return m ? 'ticks:' + m[1] : null;",
  "    }",
  "  } catch {}",
  "  return null;",
  "}",
  "const outFile = tmpArg || (pidFile + '.' + pid + '.published.tmp');",
  "fs.writeFileSync(outFile, JSON.stringify({ pid, start: startIdentity(), token }));",
].join('\n');

// POSIX: publish the shell's live PID before the identity helper runs, then exec gh in place so the tracked PID is the real gh process.
/** @internal Exposed for tests. */
export const POSIX_TRACKED_GH_SCRIPT = [
  'pid_file="$1"',
  'node_bin="$2"',
  'helper="$3"',
  'shift 3',
  'token_json="null"',
  '[ -n "$OMC_FLEET_GH_TOKEN" ] && token_json="\\"$OMC_FLEET_GH_TOKEN\\""',
  'printf \'{"pid":%s,"start":null,"token":%s}\' "$$" "$token_json" > "$pid_file.$$.tmp" && mv "$pid_file.$$.tmp" "$pid_file" || exit 1',
  'tmp_file="$pid_file.$$.published.tmp"',
  '"$node_bin" -e "$helper" "$$" "$pid_file" "$tmp_file" || exit 1',
  'mv "$tmp_file" "$pid_file" || exit 1',
  'exec gh "$@"',
].join('\n');

/** @internal Exposed for tests. */
export const TRACKED_GH_SCRIPT = [
  "const fs = require('fs');",
  "const { spawn, spawnSync } = require('child_process');",
  "const [pidFile, timeoutArg, ...ghArgs] = process.argv.slice(1);",
  "const timeoutMs = Number(timeoutArg) > 0 ? Number(timeoutArg) : 60000;",
  "const token = process.env.OMC_FLEET_GH_TOKEN || null;",
  "function startIdentity(pid, timeoutBudgetMs) {",
  "  const platform = process.env.OMC_FLEET_GH_TEST_PLATFORM || process.platform;",
  "  const probeTimeout = Math.max(1, Math.min(3000, typeof timeoutBudgetMs === 'number' ? timeoutBudgetMs : 3000));",
  "  try {",
  "    if (platform === 'linux') {",
  "      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');",
  "      const closeParen = stat.lastIndexOf(')');",
  "      if (closeParen === -1) return null;",
  "      const startTime = parseInt(stat.substring(closeParen + 2).split(' ')[19] || '', 10);",
  "      return Number.isNaN(startTime) ? null : String(startTime);",
  "    }",
  "    if (platform === 'darwin') {",
  "      const r = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: Math.min(2000, probeTimeout), windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });",
  "      if (r.status !== 0 || !r.stdout) return null;",
  "      const time = new Date(r.stdout.trim() + ' UTC').getTime();",
  "      return Number.isNaN(time) ? null : String(time);",
  "    }",
  "    if (platform === 'win32') {",
  "      const cmd = '$p = Get-Process -Id ' + pid + ' -ErrorAction Stop; if ($p -and $p.StartTime) { $p.StartTime.ToUniversalTime().Ticks }';",
  "      const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', timeout: probeTimeout, windowsHide: true });",
  "      if (r.status !== 0 || !r.stdout) return null;",
  "      const m = r.stdout.trim().match(/^(\\d+)$/);",
  "      return m ? 'ticks:' + m[1] : null;",
  "    }",
  "  } catch {}",
  "  return null;",
  "}",
  "const wrapperPid = process.pid;",
  "const wrapperStart = startIdentity(wrapperPid);",
  "function publish(pid, start) {",
  "  const tmp = pidFile + '.' + pid + '.tmp';",
  "  fs.writeFileSync(tmp, JSON.stringify({ pid, start, token, wrapperPid, wrapperStart }));",
  "  fs.renameSync(tmp, pidFile);",
  "}",
  "function publishOwned(pid, start, expectedPid) {",
  "  try {",
  "    const current = JSON.parse(fs.readFileSync(pidFile, 'utf8'));",
  "    if (!current || typeof current !== 'object' || current.token !== token || current.pid !== expectedPid) return;",
  "  } catch { return; }",
  "  publish(pid, start);",
  "}",
  "function markChildExited() {",
  "  try {",
  "    const current = JSON.parse(fs.readFileSync(pidFile, 'utf8'));",
  "    if (!current || typeof current !== 'object' || current.token !== token) return;",
  "    if (child && typeof child.pid === 'number' && current.pid !== child.pid) return;",
  "    const tmp = pidFile + '.done.tmp';",
  "    fs.writeFileSync(tmp, JSON.stringify({ ...current, cleanupPending: false }));",
  "    fs.renameSync(tmp, pidFile);",
  "  } catch {}",
  "}",
  "let child = null;",
  "let timedOut = false;",
  "let publishFailed = false;",
  "let timer = null;",
  "function fail(err) {",
  "  publishFailed = true;",
  "  process.stderr.write(String(err && err.message ? err.message : err));",
  "  if (timer !== null) clearTimeout(timer);",
  "  if (child !== null) { try { child.kill('SIGKILL'); } catch {} }",
  "}",
  "try {",
  "  publish(wrapperPid, wrapperStart);",
  "} catch (err) {",
  "  fail(err);",
  "  process.exitCode = 1;",
  "}",
  "if (!publishFailed) {",
  "  child = spawn('gh', ghArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });",
  "  const deadline = Date.now() + timeoutMs;",
  "  timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, timeoutMs);",
  "  if (typeof child.pid === 'number') {",
  "    try {",
  "      if (process.env.OMC_FLEET_GH_FAIL_AFTER_SPAWN === '1') throw new Error('injected child publication failure');",
  "      const delayMs = Number(process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS || '0');",
  "      if (delayMs > 0) { const end = Date.now() + delayMs; while (Date.now() < end) {} }",
  "      publishOwned(child.pid, null, process.pid);",
  "      if (Date.now() >= deadline) { timedOut = true; try { child.kill('SIGKILL'); } catch {} }",
  "      else {",
  "        const start = startIdentity(child.pid, deadline - Date.now());",
  "        if (start !== null) publishOwned(child.pid, start, child.pid);",
  "        if (Date.now() >= deadline && !timedOut) { timedOut = true; try { child.kill('SIGKILL'); } catch {} }",
  "      }",
  "    } catch (err) { fail(err); }",
  "  }",
  "  child.stdout.on('data', (chunk) => process.stdout.write(chunk));",
  "  child.stderr.on('data', (chunk) => process.stderr.write(chunk));",
  "  child.on('error', (err) => { fail(err); });",
  "  child.on('close', (code) => { if (timer !== null) clearTimeout(timer); if (!publishFailed) markChildExited(); process.exitCode = (publishFailed || timedOut) ? 1 : (typeof code === 'number' ? code : 1); });",
  "}",
].join('\n');

function ticksOf(identity: string | null): string | null {
  return identity ? /^(?:ticks:)?(\d+)$/.exec(identity)?.[1] ?? null : null;
}

function isProcessLive(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    const state = closeParen >= 0 ? stat.charAt(closeParen + 2) : '';
    if (state === 'Z' || state === 'X') return false;
  } catch {
    // /proc unavailable (or non-Linux) -- signal 0 result stands.
  }
  return true;
}

function findTokenProcesses(token: string): number[] | null {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    // Without procfs there is no way to enumerate processes by environment token.
    return null;
  }
  const needle = `OMC_FLEET_GH_TOKEN=${token}`;
  const pids: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || !isProcessLive(pid)) continue;
    try {
      const env = readFileSync(`/proc/${pid}/environ`, 'utf8');
      if (env.split('\0').includes(needle)) pids.push(pid);
    } catch {
      // Unreadable environment is not a match.
    }
  }
  return pids;
}

function killTokenProcesses(token: string): boolean | null {
  const deadline = Date.now() + 5000;
  let processes = findTokenProcesses(token);
  if (processes === null) return null;
  for (const pid of processes) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  while ((processes = findTokenProcesses(token)) !== null && processes.length > 0 && Date.now() < deadline) {
    const until = Date.now() + 10;
    while (Date.now() < until) { /* wait for termination */ }
  }
  return processes !== null && processes.length === 0;
}

/** Atomically update cleanup state without truncating the existing ownership fence. */
function markSidecarCleanupState(pidFile: string, cleanupPending: boolean): void {
  try {
    const parsed = JSON.parse(readFileSync(pidFile, 'utf8')) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return;
    atomicWriteJsonSync(pidFile, { ...parsed, cleanupPending });
  } catch {
    // Leave the existing sidecar untouched; clearEffectChildPidFile preserves unconfirmed markers.
  }
}

/** @internal After the Windows wrapper exits, terminate and wait for its actual gh child if it is still alive. */
export function drainTrackedChild(pidFile: string, expectedToken: string, scanToken: boolean): boolean {
  let pid: number | null = null;
  let start: string | null = null;
  let token: string | null = expectedToken;
  let inspectionFailed = false;
  try {
    const raw = readFileSync(pidFile, 'utf8');
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown; start?: unknown; token?: unknown; cleanupPending?: unknown } | null;
      if (parsed && typeof parsed === 'object' && parsed.cleanupPending === false) return true;
      if (parsed && typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        pid = parsed.pid;
        if (typeof parsed.start === 'string' && parsed.start.length > 0) start = parsed.start;
        if (typeof parsed.token === 'string' && parsed.token.length > 0) token = parsed.token;
      }
    } catch {
      // The runner writes a `pending` marker before spawn; anything else is unreadable ownership state.
      if (raw.trim() !== 'pending') inspectionFailed = true;
    }
  } catch (err: unknown) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
    if (code !== 'ENOENT') inspectionFailed = true;
  }

  let killedDirect = false;
  let identityMismatch = false;
  let identityUnverified = false;
  let replacementStart: string | null = null;
  let confirmed = true;
  if (pid !== null && pid !== process.pid && isProcessLive(pid)) {
    let identityOk = false;
    if (start === null) {
      identityUnverified = true;
    } else {
      const current = getProcessStartIdentitySync(pid);
      if (current === null) {
        identityUnverified = true;
      } else if (current !== start) {
        identityMismatch = true;
        replacementStart = current;
      } else {
        identityOk = true;
      }
    }
    if (identityOk) {
      let killFailed = false;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        killFailed = true;
      }
      if (isProcessLive(pid)) {
        if (killFailed) {
          confirmed = false;
        } else {
          const deadline = Date.now() + 5000;
          while (isProcessLive(pid) && Date.now() < deadline) {
            const until = Date.now() + 10;
            while (Date.now() < until) { /* wait for termination */ }
          }
          if (isProcessLive(pid)) confirmed = false;
          else killedDirect = true;
        }
      } else {
        killedDirect = true;
      }
    } else if (identityUnverified) {
      confirmed = false;
    }
  }

  const confirmedByDirect = confirmed;
  const tokenToUse = token ?? expectedToken;
  let independentlyConfirmed = false;
  if (scanToken && tokenToUse) {
    const tokenConfirmed = killTokenProcesses(tokenToUse);
    if (tokenConfirmed === false) confirmed = false;
    else if (tokenConfirmed === true) independentlyConfirmed = true;
    const remainingTokenProcesses = findTokenProcesses(tokenToUse);
    if (!killedDirect && !identityUnverified && process.platform === 'win32' && pid !== null && (remainingTokenProcesses === null || remainingTokenProcesses.length === 0)) {
      const startTicks = ticksOf(start);
      const replacementTicks = identityMismatch ? ticksOf(replacementStart) : null;
      if (startTicks === null || (identityMismatch && replacementTicks === null)) {
        confirmed = false;
      } else {
        const filters = [
          `$_.ProcessId -ne ${pid}`,
          `$_.CreationDate -ne $null -and ([DateTime]$_.CreationDate).ToUniversalTime().Ticks -ge ${startTicks}`,
        ];
        if (replacementTicks) {
          filters.push(`$_.CreationDate -ne $null -and ([DateTime]$_.CreationDate).ToUniversalTime().Ticks -lt ${replacementTicks}`);
        }
        const cmd = `$ErrorActionPreference = 'Stop'; $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" -ErrorAction Stop | Where-Object { ${filters.join(' -and ')} }); foreach ($child in $children) { Stop-Process -Id $child.ProcessId -Force -ErrorAction SilentlyContinue }; foreach ($child in $children) { Wait-Process -Id $child.ProcessId -Timeout 5 -ErrorAction SilentlyContinue }`;
        try {
          const cleanup = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
            encoding: 'utf8', timeout: 5000, windowsHide: true,
          });
          if (cleanup.status !== 0 || cleanup.error || cleanup.signal || (cleanup.stderr ?? '').trim().length > 0) confirmed = false;
          // Without procfs the token scan cannot prove absence; the successful descendant cleanup does.
          else if (remainingTokenProcesses === null && confirmedByDirect) {
            confirmed = true;
            independentlyConfirmed = true;
          }
        } catch {
          confirmed = false;
        }
      }
    }
  }
  if (inspectionFailed) {
    // Unknown sidecar state is only cleared when termination was independently established.
    if (!independentlyConfirmed) confirmed = false;
  }
  return confirmed;
}

export const defaultGhRunner: GhRunner = (args, options) => {
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const pidFile = process.env.OMC_FLEET_GH_PID_FILE;
  if (pidFile) {
    // Publish an in-flight marker before spawning the wrapper, which replaces it atomically with the real gh PID.
    writeFileSync(pidFile, 'pending');
    if (process.platform === 'win32') {
      // On Windows a Node wrapper tracks its gh child and enforces the deadline itself.
      const token = randomUUID();
      const result = spawnSync(process.execPath, ['-e', TRACKED_GH_SCRIPT, pidFile, String(timeoutMs), ...args], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs + 10_000,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, OMC_FLEET_GH_TOKEN: token },
      });
      const drained = drainTrackedChild(pidFile, token, result.status !== 0 || Boolean(result.signal));
      markSidecarCleanupState(pidFile, !drained);
      if (!drained) {
        const stderr = `${result.stderr ?? ''}${result.stderr ? '\n' : ''}gh child cleanup could not be confirmed`;
        return { status: result.status && result.status !== 0 ? result.status : 1, stdout: result.stdout ?? '', stderr };
      }
      return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    }
    // On POSIX the shell publishes its own identity and then execs gh; drain any orphaned identity helper on failure.
    const token = randomUUID();
    const result = spawnSync(
      'sh',
      ['-c', POSIX_TRACKED_GH_SCRIPT, 'omc-gh', pidFile, process.execPath, TRACKED_IDENTITY_SCRIPT, ...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, OMC_FLEET_GH_TOKEN: token },
      },
    );
    const drained = drainTrackedChild(pidFile, token, result.status !== 0 || Boolean(result.signal));
    markSidecarCleanupState(pidFile, !drained);
    if (!drained) {
      const stderr = `${result.stderr ?? ''}${result.stderr ? '\n' : ''}gh child cleanup could not be confirmed`;
      return { status: result.status && result.status !== 0 ? result.status : 1, stdout: result.stdout ?? '', stderr };
    }
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }
  const result = spawnSync('gh', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

export interface MapRef {
  repo: string;
  number: number;
}

/** Parse `owner/repo#46` (repo optional — defaults to the current repository's origin). */
export function parseMapRef(raw: string, fallbackRepo?: string): MapRef | null {
  const match = /^(?:([^/\s#]+)\/([^/\s#]+))?#?(\d+)$/.exec(raw.trim());
  if (!match) return null;
  const repo = match[1] && match[2] ? `${match[1]}/${match[2]}` : fallbackRepo;
  if (!repo) return null;
  return { repo, number: Number(match[3]) };
}

interface GhIssueView {
  number: number;
  state: string;
  labels?: Array<{ name?: string } | string>;
  assignees?: unknown[];
  body?: string;
  parent?: { number?: number } | null;
  blockedBy?: { nodes?: Array<{ number?: number; state?: string }> } | null;
}

function normalizeView(view: GhIssueView): TicketRecord {
  const labels = (view.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name ?? '')).filter(Boolean);
  return {
    number: view.number,
    state: view.state === 'CLOSED' ? 'CLOSED' : 'OPEN',
    labels,
    assignees: view.assignees?.length ?? 0,
    body: view.body ?? '',
    nativeParent: view.parent?.number ?? null,
    nativeBlockedBy: (view.blockedBy?.nodes ?? []).map((node) => node.number).filter((n): n is number => typeof n === 'number'),
  };
}

const VIEW_FIELDS = 'number,state,labels,assignees,body,parent,blockedBy';

/**
 * Load every record the frontier computation needs: the map's children
 * candidates (found by body search — the relation that works on live maps),
 * plus any issue referenced as a blocker so its state resolves. An unreadable
 * issue is skipped; the enumerator treats an unknown blocker as open (safe).
 */
export function loadMapRecords(ref: MapRef, gh: GhRunner = defaultGhRunner): TicketRecord[] {
  const seen = new Map<number, TicketRecord>();

  const list = gh(['issue', 'list', '--repo', ref.repo, '--state', 'all', '--limit', '200', '--search', `${ref.number} in:body`, '--json', 'number,state,labels,assignees,body']);
  const candidates: GhIssueView[] = list.status === 0 ? safeJson<GhIssueView[]>(list.stdout, []) : [];
  // The map itself is not a child but references may resolve to it.
  const mapView = gh(['issue', 'view', String(ref.number), '--repo', ref.repo, '--json', VIEW_FIELDS]);
  const views: GhIssueView[] = [...candidates];
  if (mapView.status === 0) {
    const parsed = safeJson<GhIssueView | null>(mapView.stdout, null);
    if (parsed) views.push(parsed);
  }

  // Pull native relations for candidates (list --json does not carry them),
  // then chase every body-named reference for blocker states.
  const refsToView = new Set<number>(views.map((view) => view.number));
  for (const view of views) {
    const detail = gh(['issue', 'view', String(view.number), '--repo', ref.repo, '--json', VIEW_FIELDS]);
    if (detail.status !== 0) continue;
    const parsed = safeJson<GhIssueView | null>(detail.stdout, null);
    if (parsed) seen.set(parsed.number, normalizeView(parsed));
  }
  for (const record of [...seen.values()]) {
    for (const referenced of bodyIssueRefs(record.body)) {
      if (!refsToView.has(referenced)) refsToView.add(referenced);
    }
  }
  for (const number of refsToView) {
    if (seen.has(number)) continue;
    const detail = gh(['issue', 'view', String(number), '--repo', ref.repo, '--json', VIEW_FIELDS]);
    if (detail.status !== 0) continue;
    const parsed = safeJson<GhIssueView | null>(detail.stdout, null);
    if (parsed) seen.set(parsed.number, normalizeView(parsed));
  }
  return [...seen.values()];
}

function bodyIssueRefs(body: string): number[] {
  return [...body.matchAll(/#(\d+)|\/issues\/(\d+)/g)].map((match) => Number(match[1] ?? match[2]));
}

function safeJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export interface PlannedTicket {
  number: number;
  gateClass: 'auto' | 'human';
  /** auto only: ingest with these criteria, or draft first and stop for acceptance. */
  disposition: 'ingest-with-criteria' | 'draft-criteria-then-stop';
  awaitingHuman: boolean;
  malformedEdge: boolean;
}

export interface MapPlan {
  map: MapRef;
  planned: PlannedTicket[];
  frontier: Frontier;
}

/** The plan a dry run prints and a real run acts on: the enumerator's verdict, classified. */
export function planFromMap(ref: MapRef, records: readonly TicketRecord[]): MapPlan {
  const frontier = enumerateFrontier(ref.number, records);
  const classify = (ticket: FrontierTicket): PlannedTicket => ({
    number: ticket.number,
    gateClass: ticket.gateClass,
    disposition: ticket.gateClass === 'auto'
      ? (ticket.hasCriteria ? 'ingest-with-criteria' : 'draft-criteria-then-stop')
      : 'ingest-with-criteria',
    awaitingHuman: ticket.awaitingHuman,
    malformedEdge: ticket.malformedEdge,
  });
  return {
    map: ref,
    frontier,
    planned: [...frontier.auto.map(classify), ...frontier.human.map(classify)],
  };
}

export function renderMapPlan(plan: MapPlan): string {
  const lines: string[] = [];
  lines.push(`map ${plan.map.repo}#${plan.map.number} — frontier plan (dry run, nothing written)`);
  const auto = plan.planned.filter((t) => t.gateClass === 'auto');
  const human = plan.planned.filter((t) => t.gateClass === 'human');
  lines.push(`auto-executable (${auto.length}):`);
  if (auto.length === 0) lines.push('  (none)');
  for (const ticket of auto) {
    lines.push(`  #${ticket.number} — ${ticket.disposition}${ticket.malformedEdge ? ' [malformed edge — human-gated for safety]' : ''}`);
  }
  lines.push(`human-gated (${human.length}):`);
  if (human.length === 0) lines.push('  (none)');
  for (const ticket of human) {
    lines.push(`  #${ticket.number}${ticket.awaitingHuman ? ' — already awaiting human' : ' — routes to human, never auto-claimed'}${ticket.malformedEdge ? ' [malformed edge]' : ''}`);
  }
  if (plan.frontier.malformedEdges.length > 0) {
    lines.push(`malformed edges (safe direction, not auto-runnable): ${plan.frontier.malformedEdges.map((n) => `#${n}`).join(', ')}`);
  }
  return lines.join('\n');
}
// ---------------------------------------------------------------------------
// Actions (ticket #54): the writes the plan acts on. Everything the plan
// classified, executed in frontier order — auto tickets are claimed with
// provenance, human-gated tickets are surfaced but NEVER claimed, and a
// criteria-less ticket gets drafted criteria and the run stops for human
// acceptance before any story executes.
// ---------------------------------------------------------------------------

export interface Provenance {
  /** Session id stamped into the provenance comment (the launcher's uuid). */
  sessionId: string;
  /** AFK or interactive; recorded so a crashed unattended claim is visible. */
  mode: 'afk' | 'hitl';
  /** ISO 8601 claim time. */
  at: string;
}

export interface ActionOutcome {
  ticket: number;
  action: 'claimed' | 'drafted-then-stopped' | 'routed-to-human' | 'skipped';
  detail?: string;
}

/** Pure: the criteria draft a human edits to unblock a criteria-less ticket. */
export function draftCriteriaFromQuestion(body: string): string[] {
  const section = /^\s*##\s*Question\s*$/im.exec(body);
  const rest = section ? body.slice(section.index + section[0].length) : body;
  const question = rest
    .split(/^\s*##\s+/m)[0]!
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('<!--'))[0] ?? 'the ticket question';
  return [
    `- [ ] ${question}`,
    '- [ ] The resolution is recorded on this ticket with evidence a reviewer can check',
  ];
}

export function renderProvenance(ref: MapRef, ticket: number, provenance: Provenance): string {
  return [
    `Claimed by an automated ralph planning run (mode: ${provenance.mode}).`,
    '',
    `- session: \`${provenance.sessionId}\``,
    `- claimed at: ${provenance.at}`,
    `- map: ${ref.repo}#${ref.number}`,
    '',
    'Claimed via assignee; this comment is the provenance record. If the run dies, this comment is what a human clears.',
  ].join('\n');
}

export function renderRoutingComment(ref: MapRef, ticket: number, awaitingHuman: boolean): string {
  return awaitingHuman
    ? `Surfaced to a human by an automated ralph planning run: this ticket is a human gate (wayfinder:grilling / wayfinder:prototype / bare wayfinder:task). No auto-run. Already marked awaiting-human.`
    : `Surfaced to a human by an automated ralph planning run: this ticket is a human gate (wayfinder:grilling / wayfinder:prototype / bare wayfinder:task). It was NOT claimed and will not be executed headlessly. Marked \`${WAYFINDER_AWAITING_HUMAN_LABEL}\`.`;
}

/** Comment runner: returns the gh exit status. Injectable for tests. */
export type CommentRunner = (ref: MapRef, ticket: number, body: string) => number | null;

export const defaultCommentRunner: CommentRunner = (ref, ticket, body) => {
  // Body via stdin (--body-file -): cmd.exe codepages mangle non-ASCII argv.
  const result = spawnSync('gh', ['issue', 'comment', String(ticket), '--repo', ref.repo, '--body-file', '-'], {
    input: body,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
  return result.status;
};

export interface ExecuteActionsOptions {
  provenance: Provenance;
  gh?: GhRunner;
  /** Comment runner (gh by default); injected in tests. */
  comment?: CommentRunner;
}

export function executePlanActions(plan: MapPlan, options: ExecuteActionsOptions): ActionOutcome[] {
  const gh = options.gh ?? defaultGhRunner;
  const comment = options.comment ?? defaultCommentRunner;
  const outcomes: ActionOutcome[] = [];
  for (const ticket of plan.planned) {
    if (ticket.gateClass === 'human') {
      if (ticket.awaitingHuman) {
        outcomes.push({ ticket: ticket.number, action: 'skipped', detail: 'already awaiting human' });
        continue;
      }
      const labeled = gh(['issue', 'edit', String(ticket.number), '--repo', plan.map.repo, '--add-label', WAYFINDER_AWAITING_HUMAN_LABEL]);
      const commented = comment(plan.map, ticket.number, renderRoutingComment(plan.map, ticket.number, false));
      outcomes.push({
        ticket: ticket.number,
        action: labeled.status === 0 && commented === 0 ? 'routed-to-human' : 'skipped',
        detail: labeled.status === 0 ? undefined : `label failed (gh exit ${labeled.status})`,
      });
      continue;
    }

    // auto-executable: claim atomically, then record provenance.
    const assigned = gh(['issue', 'edit', String(ticket.number), '--repo', plan.map.repo, '--add-assignee', '@me']);
    if (assigned.status !== 0) {
      outcomes.push({ ticket: ticket.number, action: 'skipped', detail: `claim failed (gh exit ${assigned.status})` });
      continue;
    }
    comment(plan.map, ticket.number, renderProvenance(plan.map, ticket.number, options.provenance));
    if (ticket.disposition === 'draft-criteria-then-stop') {
      const records = loadMapRecords(plan.map, gh);
      const record = records.find((r) => r.number === ticket.number);
      const draft = draftCriteriaFromQuestion(record?.body ?? '');
      gh(['issue', 'edit', String(ticket.number), '--repo', plan.map.repo, '--add-label', WAYFINDER_AWAITING_HUMAN_LABEL]);
      comment(
        plan.map,
        ticket.number,
        `Drafted acceptance criteria (ralph planning run — EDIT AND ACCEPT before any execution):\n\n${draft.join('\n')}`,
      );
      // The pass keeps going: routing and claiming are bookkeeping a human
      // benefits from immediately. The STOP is the launch decision — the
      // caller sees a drafted-then-stopped outcome and must not start the loop
      // until the criteria are edited and accepted.
      outcomes.push({ ticket: ticket.number, action: 'drafted-then-stopped', detail: `${draft.length} drafted criteria — human acceptance required` });
      continue;
    }
    outcomes.push({ ticket: ticket.number, action: 'claimed', detail: 'criteria present — ready for ingestion' });
  }
  return outcomes;
}

export function renderActionOutcomes(outcomes: readonly ActionOutcome[]): string {
  const lines = ['map run actions:'];
  if (outcomes.length === 0) lines.push('  (nothing to do)');
  for (const outcome of outcomes) {
    lines.push(`  #${outcome.ticket} — ${outcome.action}${outcome.detail ? ` (${outcome.detail})` : ''}`);
  }
  return lines.join('\n');
}
