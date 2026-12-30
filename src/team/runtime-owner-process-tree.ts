import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { captureOwnedProcessGroup, terminateOwnedProcessGroup } from '../platform/process-utils.js';
import { readWindowsProcessTableSync } from '../platform/windows-process-table.js';
import { readLinuxBootId, readLinuxProcStat, uniquePids } from './scale-up-descendants.js';
import { teamOmcRoot } from './state-paths.js';
import { currentProcessStartIdentity, isProcessIdentityDead, isValidProcessStartIdentity, isValidStrictProcessStartIdentity, observeProcessIdentity } from './team-owner-epoch.js';
import { sanitizeName } from './team-name.js';

interface OwnerGroupMember {
  pid: number;
  session: number;
  startTicks: number;
}

type OwnerGroupInspection =
  | { status: 'stopped' }
  | { status: 'alive'; members: OwnerGroupMember[] }
  | { status: 'unknown' };

/**
 * The detached owner has a single source of truth for whether its process group is gone,
 * still ours and running, or cannot be proven either way. `stopped` authorizes continuing
 * cleanup without sending a signal; `ours-running` authorizes stopping our own group;
 * `unknown` must fail closed (and names any processes that remain unproven).
 */
export type ServiceOwnerGroupState =
  | { status: 'stopped' }
  | { status: 'ours-running'; pids: number[]; leaderAlive: boolean }
  | { status: 'unknown'; pids?: number[] };

function isProcessGroupConfirmedEmpty(groupId: number): boolean {
  try {
    process.kill(-groupId, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

const execFileAsync = promisify(execFile);

interface WindowsOwnerTreeMember {
  pid: number;
  startTicks: string;
  depth: number;
}

type WindowsOwnerTree =
  | { status: 'stopped' }
  | { status: 'unknown'; pids?: number[] }
  | { status: 'ours-running'; leaderAlive: boolean; members: WindowsOwnerTreeMember[] };

/** Paths that identify a team's repository and worktrees in Windows process command lines. */
export function ownerTeamTreePaths(
  cwd: string,
  config?: {
    name?: string;
    team_state_root?: string;
    workers?: ReadonlyArray<{
      working_dir?: string;
      worktree_path?: string;
      worktree_repo_root?: string;
    }>;
  },
): string[] {
  const paths = new Set<string>();
  const add = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed) paths.add(trimmed);
  };
  add(cwd);
  add(config?.team_state_root);
  if (config?.name) {
    const teamRoot = join(teamOmcRoot(cwd), 'team', sanitizeName(config.name));
    add(teamRoot);
    add(join(teamRoot, 'worktrees'));
  }
  for (const worker of config?.workers ?? []) {
    add(worker.working_dir);
    add(worker.worktree_path);
    add(worker.worktree_repo_root);
  }
  return [...paths];
}

function normalizeWindowsCommandLinePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function windowsCommandLineNamesTeam(commandLine: string, teamPaths: readonly string[]): boolean {
  if (!commandLine || teamPaths.length === 0) return false;
  const normalizedCommandLine = commandLine.replace(/\\/g, '/').toLowerCase();
  for (const teamPath of teamPaths) {
    const normalizedPath = normalizeWindowsCommandLinePath(teamPath);
    if (!normalizedPath) continue;
    let index = normalizedCommandLine.indexOf(normalizedPath);
    while (index !== -1) {
      const before = index > 0 ? normalizedCommandLine[index - 1] : undefined;
      const after = normalizedCommandLine[index + normalizedPath.length];
      const beforeOk = before === undefined
        || (!/[a-z0-9._-]/.test(before) && !(normalizedPath.startsWith('/') && before === '/'));
      const afterOk = after === undefined || !/[a-z0-9._-]/.test(after);
      if (beforeOk && afterOk) return true;
      index = normalizedCommandLine.indexOf(normalizedPath, index + 1);
    }
  }
  return false;
}

/** The shutdown process and its ancestors in the table are never the dead owner's hook orphans. */
function windowsSelfAndAncestorPids(table: Map<number, { ppid: number; startTicks: string | null }>): Set<number> {
  const pids = new Set<number>([process.pid]);
  let cursor = process.pid;
  for (;;) {
    if (cursor <= 1) break;
    const row = table.get(cursor);
    if (!row) break;
    const parentPid = row.ppid;
    if (parentPid <= 1 || parentPid === cursor || pids.has(parentPid)) break;
    const parent = table.get(parentPid);
    if (!parent) break;
    if (row.startTicks !== null && parent.startTicks !== null) {
      try {
        if (BigInt(parent.startTicks) > BigInt(row.startTicks)) break;
      } catch {
        break;
      }
    }
    pids.add(parentPid);
    cursor = parentPid;
  }
  return pids;
}

function windowsParentLinkIsBroken(table: Map<number, { ppid: number; startTicks: string | null }>, entry: { pid: number; ppid: number; startTicks: string | null }): boolean {
  if (entry.ppid <= 1 || entry.ppid === entry.pid) return false;
  const parent = table.get(entry.ppid);
  if (!parent) return true;
  if (parent.startTicks === null || entry.startTicks === null) return false;
  try {
    return BigInt(parent.startTicks) > BigInt(entry.startTicks);
  } catch {
    return false;
  }
}

function windowsOwnerStartTicks(
  serviceOwnerStartedAt: string | undefined,
  processStartedAt: string,
): string | null {
  const strict = isValidStrictProcessStartIdentity(serviceOwnerStartedAt, 'win32')
    ? serviceOwnerStartedAt
    : isValidStrictProcessStartIdentity(processStartedAt, 'win32')
      ? processStartedAt
      : undefined;
  if (!strict) return null;
  const match = /^win32:([1-9]\d*)$/.exec(strict);
  return match ? match[1] : null;
}

/**
 * Windows has no POSIX process group. Bind the owner's Git/hook descendants to
 * its creation time through trusted Win32_Process parent links: a child must
 * have started no earlier than its parent, and a reused owner PID excludes
 * children created by the new incarnation. An unreadable child under an owned
 * process makes the tree unknown so cleanup fails closed.
 *
 * Once the owner is dead, a parent link alone proves nothing: another process
 * may have had its PID in the meantime and left the child. Such a child counts
 * as the owner's only if it is in `verified`, the processes (`pid:startTicks`)
 * found under the live owner before. Any other makes the tree unknown.
 *
 * A hook grandchild can outlive its direct parent, breaking the parent chain.
 * Once the owner is dead, we also inspect the same table for processes started
 * at or after the owner whose parent is missing or was replaced by a newer
 * process, and that can be tied to this team by a command line naming the
 * repository or a worktree. Those processes make the tree unknown and are
 * named in the refusal, but are never terminated on that evidence alone. This
 * tie is best-effort: a hook whose command line does not name the repository or
 * one of its worktrees cannot be distinguished from an unrelated orphan from
 * the available data and is therefore not refused. Unrelated orphans that do
 * not name the team remain ignored so an ordinary Windows shutdown still works.
 */
function readWindowsOwnerTree(
  pid: number,
  rootStartTicks: string,
  teamPaths: readonly string[] = [],
  verified: ReadonlySet<string> = new Set(),
): WindowsOwnerTree {
  if (!Number.isInteger(pid) || pid <= 1 || !/^[1-9]\d*$/.test(rootStartTicks)) return { status: 'unknown' };
  const table = readWindowsProcessTableSync();
  if (!table) return { status: 'unknown' };
  const rootRow = table.get(pid);
  if (rootRow && rootRow.startTicks === null) return { status: 'unknown', pids: [pid] };
  const rootTicks = BigInt(rootStartTicks);
  let rootAlive = false;
  let excludeChildAtOrAfter: bigint | undefined;
  if (rootRow && rootRow.startTicks !== null) {
    const rowTicks = BigInt(rootRow.startTicks);
    if (rowTicks === rootTicks) rootAlive = true;
    else excludeChildAtOrAfter = rowTicks;
  } else {
    try {
      process.kill(pid, 0);
      return { status: 'unknown', pids: [pid] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return { status: 'unknown', pids: [pid] };
    }
  }
  const byParent = new Map<number, Array<{ pid: number; startTicks: string | null }>>();
  for (const [childPid, entry] of table) {
    if (entry.ppid === childPid) continue;
    const list = byParent.get(entry.ppid);
    const row = { pid: childPid, startTicks: entry.startTicks };
    if (list) list.push(row);
    else byParent.set(entry.ppid, [row]);
  }
  const seen = new Set<number>([pid]);
  const members: WindowsOwnerTreeMember[] = [];
  const queue: Array<{ pid: number; startTicks: bigint; depth: number }> = [];
  let ambiguous = false;
  const ambiguousPids = new Set<number>();
  const selfAndAncestors = rootAlive ? new Set<number>() : windowsSelfAndAncestorPids(table);
  for (const child of byParent.get(pid) ?? []) {
    if (child.pid === pid || selfAndAncestors.has(child.pid)) continue;
    if (child.startTicks === null || !/^[1-9]\d*$/.test(child.startTicks)) {
      ambiguous = true;
      ambiguousPids.add(child.pid);
      continue;
    }
    const ticks = BigInt(child.startTicks);
    if (ticks < rootTicks) continue;
    if (excludeChildAtOrAfter !== undefined && ticks >= excludeChildAtOrAfter) continue;
    if (!rootAlive && !verified.has(`${child.pid}:${child.startTicks}`)) {
      ambiguous = true;
      ambiguousPids.add(child.pid);
      continue;
    }
    if (seen.has(child.pid)) continue;
    seen.add(child.pid);
    members.push({ pid: child.pid, startTicks: child.startTicks, depth: 0 });
    queue.push({ pid: child.pid, startTicks: ticks, depth: 0 });
  }
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of byParent.get(parent.pid) ?? []) {
      if (child.pid === parent.pid) continue;
      if (child.startTicks === null || !/^[1-9]\d*$/.test(child.startTicks)) {
        ambiguous = true;
        ambiguousPids.add(child.pid);
        continue;
      }
      const ticks = BigInt(child.startTicks);
      if (ticks < parent.startTicks) continue;
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      members.push({ pid: child.pid, startTicks: child.startTicks, depth: parent.depth + 1 });
      queue.push({ pid: child.pid, startTicks: ticks, depth: parent.depth + 1 });
    }
  }
  const orphanPids = new Set<number>();
  if (!rootAlive && teamPaths.length > 0) {
    for (const [candidatePid, entry] of table) {
      if (candidatePid <= 1 || candidatePid === pid || seen.has(candidatePid)
        || selfAndAncestors.has(candidatePid)) continue;
      if (entry.startTicks === null || !/^[1-9]\d*$/.test(entry.startTicks)) continue;
      let ticks: bigint;
      try {
        ticks = BigInt(entry.startTicks);
      } catch {
        continue;
      }
      if (ticks < rootTicks) continue;
      if (excludeChildAtOrAfter !== undefined && ticks >= excludeChildAtOrAfter) continue;
      if (!windowsParentLinkIsBroken(table, { pid: candidatePid, ppid: entry.ppid, startTicks: entry.startTicks })) continue;
      if (!windowsCommandLineNamesTeam(entry.commandLine, teamPaths)) continue;
      orphanPids.add(candidatePid);
    }
  }
  if (ambiguous || orphanPids.size > 0) {
    const pids = uniquePids([
      ...(rootAlive ? [pid] : []),
      ...members.map(member => member.pid),
      ...ambiguousPids,
      ...orphanPids,
    ]);
    return pids.length > 0 ? { status: 'unknown', pids } : { status: 'unknown' };
  }
  if (rootAlive) return { status: 'ours-running', leaderAlive: true, members };
  if (members.length > 0) return { status: 'ours-running', leaderAlive: false, members };
  return { status: 'stopped' };
}

/** Extra time for the helper to stop by itself. Killing it before that could leave the processes it holds suspended. */
const WINDOWS_TERMINATION_GRACE_MS = 5_000;

/**
 * Suspends the owner tree, then kills it from the leaves up. At the deadline a thread of its own resumes whatever is
 * still suspended and ends the helper, even while a process query hangs.
 */
export function windowsOwnerTreeTerminationScript(
  targets: Array<{ pid: number; startTicks: string }>,
  deadlineMs: number,
): string {
  const targetLines = targets
    .map(target => `  [pscustomobject]@{ Id = ${target.pid}; Ticks = '${target.startTicks}' }`)
    .join('\n');
  return [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Collections.Generic;',
    'using System.Diagnostics;',
    'using System.Runtime.InteropServices;',
    'using System.Threading;',
    'public static class OmcNative {',
    '  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr handle);',
    '  [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr handle);',
    '  static readonly List<Process> held = new List<Process>();',
    '  static bool closed;',
    '  public static bool Suspend(Process p) {',
    '    lock (held) {',
    '      if (closed) return false;',
    '      if (NtSuspendProcess(p.Handle) == 0) held.Add(p);',
    '      return true;',
    '    }',
    '  }',
    '  public static void ResumeAll() {',
    '    lock (held) {',
    '      closed = true;',
    '      foreach (Process p in held) { try { if (!p.HasExited) NtResumeProcess(p.Handle); } catch {} }',
    '      held.Clear();',
    '    }',
    '  }',
    '  public static void StopAfter(int ms) {',
    '    Thread t = new Thread(() => { Thread.Sleep(ms); ResumeAll(); Environment.Exit(5); });',
    '    t.IsBackground = true;',
    '    t.Start();',
    '  }',
    '}',
    '"@',
    `$deadline = ([DateTime]'1970-01-01').AddMilliseconds(${Math.floor(deadlineMs)})`,
    '$left = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds',
    'if ($left -le 0) { exit 5 }',
    '[OmcNative]::StopAfter($left)',
    '$targets = @(',
    targetLines,
    ')',
    '$owned = @{}',
    'try {',
    'foreach ($t in $targets) {',
    '  $procId = [int]$t.Id; $expected = [string]$t.Ticks',
    '  try {',
    '    $p = [System.Diagnostics.Process]::GetProcessById($procId)',
    '    if ($p.HasExited) { continue }',
    '    $actual = [string]$p.StartTime.ToUniversalTime().Ticks',
    '    if ($actual -ne $expected) { continue }',
    '    if (-not $owned.ContainsKey($procId)) {',
    '      if (-not [OmcNative]::Suspend($p)) { exit 5 }',
    '      $owned[$procId] = @{ Process = $p; Depth = 0; StartTicks = $actual }',
    '    }',
    '  } catch {}',
    '}',
    'for ($pass = 0; $pass -lt 64; $pass++) {',
    '  $added = $false',
    '  foreach ($row in Get-CimInstance Win32_Process) {',
    '    $parent = [int]$row.ParentProcessId; $id = [int]$row.ProcessId',
    '    if ($owned.ContainsKey($id) -or -not $owned.ContainsKey($parent)) { continue }',
    '    try {',
    '      $p = [System.Diagnostics.Process]::GetProcessById($id)',
    '      if ($p.HasExited) { continue }',
    '      $start = [string]$p.StartTime.ToUniversalTime().Ticks',
    '      if (-not $start -or ([bigint]$start -lt [bigint]$owned[$parent].StartTicks)) { continue }',
    '      if (-not [OmcNative]::Suspend($p)) { exit 5 }',
    '      $owned[$id] = @{ Process = $p; Depth = ([int]$owned[$parent].Depth + 1); StartTicks = $start }',
    '      $added = $true',
    '    } catch {}',
    '  }',
    '  if (-not $added) { break }',
    '}',
    'if ($owned.Count -eq 0) { exit 2 }',
    '  $ordered = $owned.Values | Sort-Object -Property Depth -Descending',
    '  foreach ($entry in $ordered) {',
    '    try {',
    '      if (-not $entry.Process.HasExited) { $entry.Process.Kill() }',
    '    } catch { exit 4 }',
    '  }',
    '  foreach ($entry in $ordered) {',
    '    $remaining = [int][Math]::Max(1, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)',
    '    if (-not $entry.Process.HasExited -and -not $entry.Process.WaitForExit($remaining)) { exit 5 }',
    '  }',
    '  exit 0',
    '} catch {',
    '  exit 6',
    '} finally {',
    '  [OmcNative]::ResumeAll()',
    '}',
  ].join('\n');
}

async function runWindowsOwnerTreeTermination(
  targets: Array<{ pid: number; startTicks: string }>,
  timeoutMs: number,
): Promise<'terminated' | 'already-dead' | 'unknown' | 'deadline-exceeded'> {
  if (targets.length === 0) return 'already-dead';
  for (const target of targets) {
    if (!Number.isSafeInteger(target.pid) || target.pid <= 1 || target.pid === process.pid
      || !/^[1-9]\d*$/.test(target.startTicks)) return 'unknown';
  }
  const deadline = Date.now() + timeoutMs;
  try {
    await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      windowsOwnerTreeTerminationScript(targets, deadline)], {
      encoding: 'utf8', timeout: Math.max(1, Math.floor(timeoutMs)) + WINDOWS_TERMINATION_GRACE_MS, windowsHide: true, maxBuffer: 1024 * 1024,
    });
    return 'terminated';
  } catch (error: unknown) {
    const status = (error as { status?: number; code?: number }).status ?? (error as { code?: number }).code;
    if (status === 2) return 'already-dead';
    if (status === 5) return 'deadline-exceeded';
    if (Date.now() >= deadline) return 'deadline-exceeded';
    return 'unknown';
  }
}

/**
 * Whether an unreadable /proc/<pid>/stat entry belongs to this user. A foreign entry cannot be a hook this owner
 * left in its session, and a denied status read (hidepid) also identifies another user's entry. A missing entry
 * means the process exited; any other read error stays inconclusive.
 */
function linuxProcEntryOwner(pid: number): 'current' | 'other' | 'gone' | 'unknown' {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid === undefined) return 'unknown';
  try {
    const uids = /^Uid:\s+(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
    if (uids === undefined) return 'unknown';
    return uids.trim().split(/\s+/).includes(String(uid)) ? 'current' : 'other';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return 'gone';
    if (code === 'EACCES' || code === 'EPERM') return 'other';
    return 'unknown';
  }
}

/** Passes after the first are short. A member would have to exit behind each of them to stay unseen. */
const OWNER_SCAN_PASSES = 25;

/**
 * One scan of the owner's process group and session; null when a process that may have left a member behind exited during it.
 * A Git hook can leave the original group with setpgrp() while remaining in the detached owner's session, so both scopes count.
 */
function scanLinuxOwnerGroup(
  groupId: number,
  settled: Set<string>,
  scanState: { ownUnreadable: boolean },
): OwnerGroupInspection | null {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return { status: 'unknown' };
  }
  const members: OwnerGroupMember[] = [];
  let skippedForeign = false;
  let skippedOwn = false;
  let exited = false;
  for (const entry of entries) {
    // A process seen outside the session stays outside: no process can join an existing session of another one.
    if (!/^\d+$/.test(entry) || settled.has(entry)) continue;
    let stat: ReturnType<typeof readLinuxProcStat>;
    try {
      stat = readLinuxProcStat(Number(entry));
    } catch {
      // A live member of our own user may have left the original group while staying in the session, so an
      // unreadable stat cannot prove the session stopped. Only ENOENT/ESRCH proves the process exited.
      const owner = linuxProcEntryOwner(Number(entry));
      if (owner === 'gone') {
        exited = true;
      } else if (owner === 'other') {
        // Hidepid entries of other users are ruled out by the empty-group probe below.
        skippedForeign = true;
      } else {
        skippedOwn = true;
        scanState.ownUnreadable = true;
      }
      continue;
    }
    const inGroup = stat?.pgid === groupId;
    const inSession = stat?.session === groupId;
    if (stat && (inGroup || inSession) && stat.state !== 'Z' && stat.state !== 'X') {
      members.push({ pid: Number(entry), session: stat.session, startTicks: stat.startTicks });
      continue;
    }
    // An unreaped zombie keeps the group or session visible even after all work has stopped.
    if (!stat || inGroup || inSession) exited = true;
    if (stat) settled.add(entry);
  }
  if (members.length > 0) return { status: 'alive', members };
  // An entry of our own user might still be in the session, so an empty group is not proof of a stopped session.
  if (skippedOwn && !exited) return { status: 'unknown' };
  if (!skippedForeign && !skippedOwn && !exited) return { status: 'stopped' };
  // An exit during this scan needs a fresh pass to catch a child it may have left in the session.
  if (exited) return null;
  // Unrelated hidepid entries of other users must not block cleanup when the group itself is empty.
  if (isProcessGroupConfirmedEmpty(groupId)) return { status: 'stopped' };
  return { status: 'unknown' };
}

function inspectOwnerGroup(groupId: number): OwnerGroupInspection {
  if (!Number.isInteger(groupId) || groupId <= 1) return { status: 'unknown' };
  if (process.platform === 'linux') {
    // A member can fork after the PID list is read and exit before its stat is read, so the child is in no list.
    // A scan that meets such an exit is repeated. Only the first scan reads every process; later ones read just the
    // processes that are new since then, which takes so little time that a busy host soon gives a scan without an exit.
    const settled = new Set<string>();
    const scanState = { ownUnreadable: false };
    for (let pass = 0; pass < OWNER_SCAN_PASSES; pass += 1) {
      const state = scanLinuxOwnerGroup(groupId, settled, scanState);
      if (state !== null) return state;
    }
    // While a busy host starts and ends processes without a pause, every scan can meet an exit, and shutdown must still
    // finish. A member stays unseen here only if it and each successor forked and exited between being listed and read,
    // once per scan. An unreadable entry of our own user stays inconclusive.
    return !scanState.ownUnreadable && isProcessGroupConfirmedEmpty(groupId) ? { status: 'stopped' } : { status: 'unknown' };
  }
  if (process.platform === 'darwin') {
    try {
      // macOS `ps` reports its session column as a kernel session pointer (or 0), not a session id.
      // Group membership comes from pgid. XNU forkproc() refuses a PID while it is still
      // in pghash or the session table, so a live process at a reused PID cannot hide
      // an older group that shares the id.
      const listing = execFileSync('ps', ['-ax', '-o', 'pid=,pgid=,stat='], {
        encoding: 'utf8', stdio: 'pipe', timeout: 2_000, windowsHide: true,
      });
      const members: OwnerGroupMember[] = [];
      for (const line of listing.split('\n')) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 3) continue;
        const pid = Number(fields[0]);
        const pgid = Number(fields[1]);
        const state = fields[2] ?? '';
        if (!Number.isInteger(pid) || pid <= 0 || pgid !== groupId) continue;
        if (state.startsWith('Z') || state.startsWith('X')) continue;
        members.push({ pid, session: groupId, startTicks: 0 });
      }
      return members.length > 0 ? { status: 'alive', members } : { status: 'stopped' };
    } catch {
      return { status: 'unknown' };
    }
  }
  return { status: 'unknown' };
}

/** Inspect the detached owner and its process group as one stopped / ours-running / unknown answer. */
export function inspectServiceOwnerGroup(
  pid: number,
  processStartedAt: string,
  serviceOwnerStartedAt?: string,
  teamPaths: readonly string[] = [],
): ServiceOwnerGroupState {
  if (!Number.isInteger(pid) || pid <= 1) return { status: 'unknown' };

  // Windows has no POSIX process group: the creation-bound owner tree is
  // verified through Win32_Process parent links and start times.
  if (process.platform === 'win32') {
    const rootStartTicks = windowsOwnerStartTicks(serviceOwnerStartedAt, processStartedAt);
    if (pid === process.pid) {
      if (!rootStartTicks) return { status: 'unknown', pids: [pid] };
      const current = currentProcessStartIdentity(pid);
      if (!current) return { status: 'unknown', pids: [pid] };
      const recorded = `win32:${rootStartTicks}`;
      return current === processStartedAt || current === recorded
        ? { status: 'ours-running', pids: [pid], leaderAlive: true }
        : { status: 'stopped' };
    }
    if (!rootStartTicks) return { status: 'unknown', pids: [pid] };
    const tree = readWindowsOwnerTree(pid, rootStartTicks, teamPaths);
    if (tree.status === 'unknown') return tree.pids && tree.pids.length > 0
      ? { status: 'unknown', pids: tree.pids }
      : { status: 'unknown' };
    if (tree.status === 'stopped') return { status: 'stopped' };
    const pids = uniquePids([
      ...(tree.leaderAlive ? [pid] : []),
      ...tree.members.map(member => member.pid),
    ]);
    return { status: 'ours-running', pids, leaderAlive: tree.leaderAlive };
  }

  if (pid === process.pid) {
    // A PID reused by this process cannot still reference the old owner's live process group.
    return isProcessIdentityDead({ pid, process_started_at: processStartedAt })
      ? { status: 'stopped' }
      : (() => {
          const current = currentProcessStartIdentity(pid);
          if (!current) return { status: 'unknown' } as const;
          return current === processStartedAt
            ? { status: 'ours-running', pids: [pid], leaderAlive: true } as const
            : { status: 'unknown' } as const;
        })();
  }
  const ownGroup = captureOwnedProcessGroup(process.pid)?.processGroupId;
  if (ownGroup === undefined || ownGroup === pid) return { status: 'unknown' };

  if (process.platform === 'linux') {
    const match = serviceOwnerStartedAt ? /^linux:([^:]+):([1-9]\d*)$/.exec(serviceOwnerStartedAt) : null;
    const strictTicks = match ? Number(match[2]) : NaN;
    const strict = match && isValidStrictProcessStartIdentity(serviceOwnerStartedAt) && Number.isSafeInteger(strictTicks)
      ? { bootId: match[1], ticks: strictTicks }
      : undefined;
    const bootId = readLinuxBootId();
    // A different boot cannot contain the recorded owner or its group, even if this
    // boot's PID table now happens to use the same pid/start-tick pair.
    if (strict && bootId && strict.bootId !== bootId) return { status: 'stopped' };

    let leaderStat: ReturnType<typeof readLinuxProcStat>;
    try {
      leaderStat = readLinuxProcStat(pid);
    } catch {
      return { status: 'unknown' };
    }
    if (leaderStat) {
      const terminal = leaderStat.state === 'Z' || leaderStat.state === 'X';
      if (strict) {
        if (!bootId) return { status: 'unknown' };
        const observed = observeProcessIdentity({ pid, process_started_at: serviceOwnerStartedAt! });
        // Unknown or unreadable identity must fail closed. `dead` also covers an owner
        // that exited between the stat read and this probe (ESRCH), whose group may still
        // hold Git/hook descendants; only a different incarnation proves the old group gone.
        if (observed === 'unknown') return { status: 'unknown' };
        if (observed === 'dead') {
          let currentStat: ReturnType<typeof readLinuxProcStat>;
          try {
            currentStat = readLinuxProcStat(pid);
          } catch {
            return { status: 'unknown' };
          }
          if (currentStat) {
            if (currentStat.startTicks !== strict.ticks) return { status: 'stopped' };
            return { status: 'unknown' };
          }
          leaderStat = null;
        }
        if (leaderStat && !terminal) {
          if (leaderStat.pgid !== pid) return { status: 'unknown', pids: [pid] };
          return { status: 'ours-running', pids: [pid], leaderAlive: true };
        }
      } else {
        if (!isValidProcessStartIdentity(processStartedAt, 'linux')) {
          return { status: 'unknown', pids: terminal ? undefined : [pid] };
        }
        if (`linux:${leaderStat.startTicks}` !== processStartedAt) return { status: 'stopped' };
        if (!terminal) return { status: 'unknown', pids: [pid] };
      }
    }

    const group = inspectOwnerGroup(pid);
    if (group.status === 'unknown') return { status: 'unknown' };
    if (group.status === 'stopped') return { status: 'stopped' };
    const memberPids = uniquePids(group.members.map(member => member.pid));
    const pids = leaderStat && leaderStat.state !== 'Z' && leaderStat.state !== 'X'
      ? uniquePids([pid, ...memberPids])
      : memberPids;
    if (!strict || !bootId) return { status: 'unknown', pids };
    if (!group.members.every(member => member.session === pid && member.startTicks >= strict.ticks)) {
      return { status: 'unknown', pids };
    }
    return { status: 'ours-running', pids, leaderAlive: false };
  }

  if (process.platform === 'darwin') {
    const strictValid = isValidStrictProcessStartIdentity(serviceOwnerStartedAt);
    let alive: 'alive' | 'gone' | 'unknown';
    try {
      process.kill(pid, 0);
      alive = 'alive';
    } catch (error) {
      alive = (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'unknown';
    }
    if (alive === 'unknown') return { status: 'unknown' };
    if (alive === 'alive') {
      if (!strictValid) return { status: 'unknown', pids: [pid] };
      const observed = observeProcessIdentity({ pid, process_started_at: serviceOwnerStartedAt! });
      if (observed === 'unknown') return { status: 'unknown' };
      // XNU forkproc() refuses a PID while it is still in pghash or the session
      // table, so a different incarnation at this PID proves the old group is gone.
      // An exited owner's group can survive, so scan it unless a PID still exists.
      if (observed === 'dead') {
        try {
          process.kill(pid, 0);
          return { status: 'stopped' };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return { status: 'unknown' };
          alive = 'gone';
        }
      }
      if (alive === 'alive') {
        const leader = inspectDarwinLeader(pid);
        if (leader.status === 'unknown') return { status: 'unknown', pids: [pid] };
        if (leader.status === 'gone') {
          alive = 'gone';
        } else if (leader.status === 'live') {
          if (leader.pgid !== pid) return { status: 'unknown', pids: [pid] };
          return { status: 'ours-running', pids: [pid], leaderAlive: true };
        }
      }
    }
    const group = inspectOwnerGroup(pid);
    if (group.status === 'unknown') return { status: 'unknown' };
    if (group.status === 'stopped') return { status: 'stopped' };
    const pids = uniquePids(group.members.map(member => member.pid));
    if (!strictValid) return { status: 'unknown', pids };
    return { status: 'ours-running', pids, leaderAlive: false };
  }

  return { status: 'unknown' };
}

function inspectDarwinLeader(
  pid: number,
): { status: 'live' | 'zombie'; pgid: number } | { status: 'gone' } | { status: 'unknown' } {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'pgid=,stat='], {
      encoding: 'utf8', stdio: 'pipe', timeout: 2_000, windowsHide: true,
    }).trim();
    const fields = out.split(/\s+/);
    const pgid = Number(fields[0]);
    const state = fields[1] ?? '';
    if (!Number.isInteger(pgid) || pgid <= 0 || !state) return { status: 'unknown' };
    return { status: state.startsWith('Z') || state.startsWith('X') ? 'zombie' : 'live', pgid };
  } catch {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { status: 'gone' };
    }
    return { status: 'unknown' };
  }
}

export type ServiceOwnerGroupTermination = 'terminated' | 'already-dead' | 'identity-mismatch' | 'unknown' | 'deadline-exceeded';

/** Kill members of the owner's session that left its process group, which the group signal does not reach. */
function killOwnerSessionMembers(sessionId: number, pids: readonly number[]): boolean {
  let killed = false;
  for (const member of pids) {
    if (member <= 1 || member === process.pid) continue;
    try {
      // The PID can have been reused since the scan, so check the session again right before the signal.
      const stat = readLinuxProcStat(member);
      if (!stat || stat.session !== sessionId || stat.pgid === sessionId) continue;
      process.kill(member, 'SIGKILL');
      killed = true;
    } catch {
      // It exited or cannot be read; the next inspection decides.
    }
  }
  return killed;
}

/** Signal the detached owner's process group and session (Git and hooks inherit them) and wait until both are gone. */
export async function terminateServiceOwnerProcessGroup(
  pid: number,
  processStartedAt: string,
  serviceOwnerStartedAt?: string,
  deadlineMs = 2_000,
  teamPaths: readonly string[] = [],
): Promise<ServiceOwnerGroupTermination> {
  if (process.platform === 'win32') {
    if (pid <= 1 || pid === process.pid) return 'identity-mismatch';
    const rootStartTicks = windowsOwnerStartTicks(serviceOwnerStartedAt, processStartedAt);
    if (!rootStartTicks) return 'unknown';
    const initial = readWindowsOwnerTree(pid, rootStartTicks, teamPaths);
    if (initial.status === 'stopped') return 'already-dead';
    if (initial.status === 'unknown') return 'unknown';
    const deadline = Date.now() + deadlineMs;
    let result: ServiceOwnerGroupTermination = 'already-dead';
    const verified = new Set(initial.members.map(member => `${member.pid}:${member.startTicks}`));
    while (true) {
      const tree = readWindowsOwnerTree(pid, rootStartTicks, teamPaths, verified);
      if (tree.status === 'unknown') return 'unknown';
      if (tree.status === 'stopped') return result;
      for (const member of tree.members) verified.add(`${member.pid}:${member.startTicks}`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return 'deadline-exceeded';
      const targets = (tree.leaderAlive
        ? [{ pid, startTicks: rootStartTicks }, ...tree.members]
        : tree.members)
        .filter(target => target.pid > 1 && target.pid !== process.pid)
        .map(target => ({ pid: target.pid, startTicks: target.startTicks }));
      if (targets.length === 0) return 'unknown';
      const termination = await runWindowsOwnerTreeTermination(targets, remaining);
      if (termination === 'unknown') return 'unknown';
      if (termination === 'deadline-exceeded') return 'deadline-exceeded';
      if (termination === 'terminated') result = 'terminated';
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  if (pid <= 1 || pid === process.pid) return 'identity-mismatch';
  const ownGroup = captureOwnedProcessGroup(process.pid)?.processGroupId;
  if (ownGroup === undefined) return 'unknown';
  if (ownGroup === pid) return 'identity-mismatch';
  const initial = inspectServiceOwnerGroup(pid, processStartedAt, serviceOwnerStartedAt, teamPaths);
  if (initial.status === 'stopped') return 'already-dead';
  if (initial.status === 'unknown') return 'unknown';
  const deadline = Date.now() + deadlineMs;
  let result: ServiceOwnerGroupTermination = 'already-dead';
  if (initial.leaderAlive && process.platform === 'linux') {
    if (!processStartedAt.startsWith('linux:')) return 'identity-mismatch';
    const terminated = await terminateOwnedProcessGroup({
      pid, processGroupId: pid, expectedStartIdentity: processStartedAt.slice('linux:'.length),
      deadlineAt: new Date(deadline).toISOString(), force: true,
    });
    if (terminated === 'identity-mismatch' || terminated === 'unknown' || terminated === 'deadline-exceeded') return terminated;
    if (terminated === 'terminated') result = 'terminated';
  } else {
    // The leader is gone, a zombie, or a live Darwin session leader; the group was
    // already proven ours by inspectServiceOwnerGroup.
    try {
      process.kill(-pid, 'SIGKILL');
      result = 'terminated';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return 'unknown';
    }
  }
  while (true) {
    const current = inspectServiceOwnerGroup(pid, processStartedAt, serviceOwnerStartedAt, teamPaths);
    if (current.status === 'stopped') return result;
    if (current.status === 'unknown') return 'unknown';
    if (Date.now() >= deadline) return 'deadline-exceeded';
    if (process.platform === 'linux' && killOwnerSessionMembers(pid, current.pids)) result = 'terminated';
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** True only when the detached owner is gone and no work remains in its process group or, on Linux, its session. */
export function isServiceOwnerGroupConfirmedStopped(
  pid: number, processStartedAt: string, serviceOwnerStartedAt?: string, teamPaths: readonly string[] = [],
): boolean {
  return inspectServiceOwnerGroup(pid, processStartedAt, serviceOwnerStartedAt, teamPaths).status === 'stopped';
}
