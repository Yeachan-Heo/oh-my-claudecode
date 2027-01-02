import { execFile, execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { readWindowsProcessTableSync } from '../platform/windows-process-table.js';
import { WINDOWS_AGENT_ROW, isWindowsAgent } from './git-agents.js';
import { uniquePids } from './scale-up-descendants.js';
import { teamOmcRoot } from './state-paths.js';
import type { ServiceOwnerGroupTermination } from './runtime-owner-process-tree.js';
import type { unfinishedProcessesOf } from './runtime-owner-unfinished-hooks.js';
import { isValidStrictProcessStartIdentity } from './team-owner-epoch.js';
import { sanitizeName } from './team-name.js';

const execFileAsync = promisify(execFile);

export interface WindowsOwnerTreeMember {
  pid: number;
  startTicks: string;
  depth: number;
}

export type WindowsOwnerTree =
  | { status: 'stopped' }
  | { status: 'unknown'; pids?: number[] }
  | { status: 'ours-running'; leaderAlive: boolean; members: WindowsOwnerTreeMember[] };

interface RegisteredCheckout {
  path: string;
  branch?: string;
}

/** The worktrees Git knows for this repository; none without a repository, and null when Git could not tell. */
function registeredCheckouts(repoRoot: string): RegisteredCheckout[] | null {
  if (!existsSync(repoRoot)) return [];
  let output: string;
  try {
    output = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      env: { ...process.env, LC_ALL: 'C' },
    });
  } catch (error) {
    const { status, stderr } = error as { status?: unknown; stderr?: unknown };
    return status === 128 && /not a git repository/i.test(String(stderr ?? '')) ? [] : null;
  }
  const checkouts: RegisteredCheckout[] = [];
  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) {
      checkouts.push({ path: line.slice('worktree '.length).trim() });
    } else if (line.startsWith('branch ') && checkouts.length > 0) {
      checkouts[checkouts.length - 1].branch = line.slice('branch '.length).trim();
    }
  }
  return checkouts.filter((checkout) => existsSync(checkout.path));
}

/** The checkout advanceLeader() selects to publish the leader branch, mirroring its worktree choice. Null when Git could not tell. */
function selectedLeaderCheckout(repoRoot: string, leaderBranch: string): string | undefined | null {
  const branchRef = `refs/heads/${leaderBranch.replace(/^refs\/heads\//, '')}`;
  const checkouts = registeredCheckouts(repoRoot);
  if (checkouts === null) return null;
  const holders = checkouts.filter((checkout) => checkout.branch === branchRef);
  if (holders.length === 0) return undefined;
  let ownRoot: string;
  try {
    ownRoot = realpathSync(repoRoot);
  } catch {
    ownRoot = repoRoot;
  }
  const own = holders.find((checkout) => {
    try {
      return realpathSync(checkout.path) === ownRoot;
    } catch {
      return checkout.path === repoRoot;
    }
  });
  if (own) return own.path;
  return holders.length === 1 ? holders[0]!.path : undefined;
}

/**
 * Paths that identify a team's repository and worktrees, in Windows process command lines and for Git hooks on Linux.
 * Null when Git could not tell where the leader is checked out: a scan without that path could miss a live hook there.
 */
export function ownerTeamTreePaths(
  cwd: string,
  config?: {
    name?: string;
    leader_cwd?: string;
    team_state_root?: string;
    service_descriptor?: {
      leader_branch?: string;
      workspace_root?: string;
    };
    workers?: ReadonlyArray<{
      working_dir?: string;
      worktree_path?: string;
      worktree_repo_root?: string;
    }>;
  },
): string[] | null {
  const paths = new Set<string>();
  const add = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed) paths.add(trimmed);
  };
  add(cwd);
  add(config?.leader_cwd);
  add(config?.team_state_root);
  add(config?.service_descriptor?.workspace_root);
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
  const leaderBranch = config?.service_descriptor?.leader_branch?.trim();
  if (leaderBranch) {
    const repoRoot = config?.service_descriptor?.workspace_root?.trim() || config?.leader_cwd?.trim() || cwd;
    const checkout = selectedLeaderCheckout(repoRoot, leaderBranch);
    if (checkout === null) return null;
    add(checkout);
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

/** The shutdown process and its ancestors in the table, from the process up. */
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

export function windowsOwnerStartTicks(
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
 * A verified process stays the owner's when its own parent has exited, and its children with it.
 * While its PID is listed without a readable start time, it may still run, which makes the tree unknown.
 *
 * The shutdown can run below a hook of the dead owner. Git and that hook still work then, so they make the tree unknown,
 * but are never members: ending them would end the shutdown too. Another program of the owner above the shutdown, such as
 * the terminal it runs in, does not count.
 *
 * A hook grandchild can outlive its direct parent, breaking the parent chain.
 * Once the owner is dead, we also inspect the same table for processes started
 * at or after the owner whose parent, or one above it that is not older than
 * the owner, is missing or was replaced by a newer process, and that can be tied to this team by a command line naming the
 * repository or a worktree. Those processes make the tree unknown and are
 * named in the refusal, but are never terminated on that evidence alone. One
 * without a readable start time counts too, unless its parent is older than the
 * owner. The ancestors of the shutdown do not: a user's shell looks the same. This
 * tie is best-effort: a hook whose command line does not name the repository or
 * one of its worktrees cannot be distinguished from an unrelated orphan from
 * the available data and is therefore not refused. Unrelated orphans that do
 * not name the team remain ignored so an ordinary Windows shutdown still works,
 * and so does a shared agent such as `gpg-agent`, which outlives its Git.
 */
export function readWindowsOwnerTree(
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
    // A shared agent is never part of the tree: it serves other repositories too.
    if (entry.ppid === childPid || isWindowsAgent(entry.name, entry.commandLine)) continue;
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
  const ancestors = Array.from(selfAndAncestors);
  /** Whether this ancestor of the shutdown is a Git process, or has one between it and the shutdown. */
  const runsShutdownThroughGit = (ancestor: number): boolean => ancestors.slice(1, ancestors.indexOf(ancestor) + 1)
    .some((between) => /^git(\.exe)?$/i.test(table.get(between)?.name ?? ''));
  for (const child of byParent.get(pid) ?? []) {
    if (child.pid === pid || (selfAndAncestors.has(child.pid) && !runsShutdownThroughGit(child.pid))) continue;
    if (child.startTicks === null || !/^[1-9]\d*$/.test(child.startTicks)) {
      ambiguous = true;
      ambiguousPids.add(child.pid);
      continue;
    }
    const ticks = BigInt(child.startTicks);
    if (ticks < rootTicks) continue;
    if (excludeChildAtOrAfter !== undefined && ticks >= excludeChildAtOrAfter) continue;
    if (selfAndAncestors.has(child.pid) || (!rootAlive && !verified.has(`${child.pid}:${child.startTicks}`))) {
      ambiguous = true;
      ambiguousPids.add(child.pid);
      continue;
    }
    if (seen.has(child.pid)) continue;
    seen.add(child.pid);
    members.push({ pid: child.pid, startTicks: child.startTicks, depth: 0 });
    queue.push({ pid: child.pid, startTicks: ticks, depth: 0 });
  }
  const verifiedPids = new Set(Array.from(verified, (identity) => Number(identity.split(':')[0])));
  for (const [verifiedPid, { startTicks }] of table) {
    if (!verifiedPids.has(verifiedPid) || seen.has(verifiedPid) || (!rootAlive && verifiedPid === process.pid)) continue;
    if (startTicks === null || !/^[1-9]\d*$/.test(startTicks)) {
      ambiguous = true;
      ambiguousPids.add(verifiedPid);
      continue;
    }
    if (!verified.has(`${verifiedPid}:${startTicks}`)) continue;
    if (selfAndAncestors.has(verifiedPid)) {
      ambiguous = true;
      ambiguousPids.add(verifiedPid);
      continue;
    }
    seen.add(verifiedPid);
    members.push({ pid: verifiedPid, startTicks, depth: 0 });
    queue.push({ pid: verifiedPid, startTicks: BigInt(startTicks), depth: 0 });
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
  /** Whether a process, or one above it since the owner started, has lost its parent. The ancestors of the shutdown and a process with the PID of the owner explain what is below them. */
  const isBelowOrphan = (candidate: number): boolean => {
    const passed = new Set<number>();
    for (let at = candidate; !passed.has(at);) {
      passed.add(at);
      const entry = table.get(at)!;
      if (entry.startTicks === null) {
        // Only a parent older than the owner is surely its real one: a PID is given out again after its process has ended.
        const parentTicks = table.get(entry.ppid)?.startTicks;
        return entry.ppid > 1 && !(parentTicks && BigInt(parentTicks) < rootTicks);
      }
      if (BigInt(entry.startTicks) < rootTicks) return false;
      // A process that got the owner's PID does not explain an orphan: a surviving hook can have started it later.
      if (windowsParentLinkIsBroken(table, { pid: at, ppid: entry.ppid, startTicks: entry.startTicks })) return true;
      if (entry.ppid <= 1 || entry.ppid === pid || selfAndAncestors.has(entry.ppid)) return false;
      at = entry.ppid;
    }
    return false;
  };
  if (!rootAlive && teamPaths.length > 0) {
    for (const [candidatePid, entry] of table) {
      if (candidatePid <= 1 || candidatePid === pid || seen.has(candidatePid)
        || selfAndAncestors.has(candidatePid)) continue;
      if (!windowsCommandLineNamesTeam(entry.commandLine, teamPaths) || isWindowsAgent(entry.name, entry.commandLine)
        || !isBelowOrphan(candidatePid)) continue;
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
    // 0, or the exit code of the helper. A process that still runs could start a child that nobody sees, so nothing is ended then.
    '  public static int Suspend(Process p) {',
    '    lock (held) {',
    '      if (closed) return 5;',
    '      try {',
    '        int status = NtSuspendProcess(p.Handle);',
    '        if (status == 0) { held.Add(p); return 0; }',
    '      } catch {}',
    '      try { return p.WaitForExit(1000) ? 0 : 6; } catch { return 6; }',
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
    // A process that cannot be read is skipped only if it has ended. Else it, or a child of it, could go on unseen once its parents are gone.
    'function Test-Ended([int]$id) {',
    '  for ($try = 0; $try -lt 20; $try++) {',
    '    try { [void][System.Diagnostics.Process]::GetProcessById($id) } catch [System.ArgumentException] { return $true } catch {}',
    '    Start-Sleep -Milliseconds 50',
    '  }',
    '  return $false',
    '}',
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
    '      $failed = [OmcNative]::Suspend($p)',
    '      if ($failed -ne 0) { exit $failed }',
    '      $owned[$procId] = @{ Process = $p; Depth = 0; StartTicks = $actual }',
    '    }',
    '  } catch { if (-not (Test-Ended $procId)) { exit 6 } }',
    '}',
    'for ($pass = 0; $pass -lt 64; $pass++) {',
    '  $added = $false',
    '  foreach ($row in Get-CimInstance Win32_Process -ErrorAction Stop) {',
    '    $parent = [int]$row.ParentProcessId; $id = [int]$row.ProcessId',
    '    if ($owned.ContainsKey($id) -or -not $owned.ContainsKey($parent)) { continue }',
    `    if (${WINDOWS_AGENT_ROW}) { continue }`,
    '    try {',
    '      $p = [System.Diagnostics.Process]::GetProcessById($id)',
    '      if ($p.HasExited) { continue }',
    '      $start = [string]$p.StartTime.ToUniversalTime().Ticks',
    // The row and the process are read at different times, so the PID can belong to another process by now. The row's date
    // has microseconds and the start time 100 ns ticks. On a mismatch nothing is killed and ownership stays unverified.
    '      if (-not $start -or -not $row.CreationDate) { exit 3 }',
    '      $created = ([DateTime]$row.CreationDate).ToUniversalTime().Ticks',
    '      if ([Math]::Abs([long]$start - [long]$created) -ge 10) { exit 3 }',
    '      if ([bigint]$start -lt [bigint]$owned[$parent].StartTicks) { continue }',
    '      $failed = [OmcNative]::Suspend($p)',
    '      if ($failed -ne 0) { exit $failed }',
    '      $owned[$id] = @{ Process = $p; Depth = ([int]$owned[$parent].Depth + 1); StartTicks = $start }',
    '      $added = $true',
    '    } catch { if (-not (Test-Ended $id)) { exit 6 } }',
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

export async function runWindowsOwnerTreeTermination(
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

type UnfinishedProcesses = ReturnType<typeof unfinishedProcessesOf>;

const identitiesOf = (members: readonly WindowsOwnerTreeMember[]): string[] => members.map(member => `${member.pid}:${member.startTicks}`);

/** The owner tree with the processes that an unfinished shutdown knew, which can have lost the parent that tied them to the owner. */
export function inspectWindowsOwnerTree(pid: number, rootStartTicks: string, teamPaths: readonly string[], unfinished: UnfinishedProcesses): WindowsOwnerTree {
  try {
    const known = new Set(unfinished.read().keys());
    const tree = readWindowsOwnerTree(pid, rootStartTicks, teamPaths, known);
    // A child found now is known later only from here: its parent can end before the next shutdown.
    if (known.size > 0 && tree.status === 'ours-running') unfinished.add(identitiesOf(tree.members));
    return tree;
  } catch {
    return { status: 'unknown' };
  }
}

/** Ends the owner tree. What it knows of the tree is recorded before anything is ended, so that the next shutdown can go on with it. */
export async function terminateWindowsOwnerTree(
  pid: number, rootStartTicks: string, deadlineMs: number, teamPaths: readonly string[], unfinished: UnfinishedProcesses,
): Promise<ServiceOwnerGroupTermination> {
  const deadline = Date.now() + deadlineMs;
  let result: ServiceOwnerGroupTermination = 'already-dead';
  let verified: Set<string>;
  try {
    verified = new Set(unfinished.read().keys());
  } catch {
    return 'unknown';
  }
  while (true) {
    const tree = readWindowsOwnerTree(pid, rootStartTicks, teamPaths, verified);
    if (tree.status === 'unknown') return 'unknown';
    if (tree.status === 'stopped') {
      let added: Iterable<string>;
      try {
        added = unfinished.remove(verified).keys();
      } catch {
        // Another process can have added one that still runs, so nobody knows yet whether all have ended.
        if (Date.now() >= deadline) return 'unknown';
        await new Promise(resolve => setTimeout(resolve, 50));
        continue;
      }
      const known = verified.size;
      // Another process found these meanwhile.
      for (const identity of added) verified.add(identity);
      if (verified.size === known) return result;
      if (Date.now() >= deadline) return 'deadline-exceeded';
      continue;
    }
    // A hook of the owner runs this shutdown, which would end itself with the tree.
    if (tree.members.some(member => member.pid === process.pid)) return 'unknown';
    for (const identity of identitiesOf(tree.members)) verified.add(identity);
    try {
      if (tree.members.length > 0) unfinished.add(identitiesOf(tree.members));
    } catch {
      return 'unknown';
    }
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
