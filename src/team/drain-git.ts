import { installDrainHooks, operationRefs } from './drain-hook-proxy.js';
import { exited, registerWriter, reservationExited } from './drain-process.js';
import { addDirectoryRenameCandidates, addSubtreeCandidates } from './drain-subtree.js';
import { releaseNestedIndex } from './drain-nested-index.js';
import { currentStrictProcessStartIdentity } from './team-owner-epoch.js';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  opendirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { shellQuote } from './tmux-session.js';
import { startWindowsDrainGit } from './windows-drain-git.js';
import { killProcessTree } from '../platform/process-utils.js';

export class DrainTimeout extends Error {}
export type DrainGit = (cwd: string, ...args: string[]) => Promise<string>;

function remaining(deadline: number): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new DrainTimeout();
  return ms;
}

function recoverDrainIndex(scratch: string, dir: string, activeMerger: string | undefined, deadline: number): void {
  // An interrupted drain from a private Git directory may still have its
  // split-index backing files there. New drains use the worktree's own files.
  for (const entry of readdirSync(scratch, { withFileTypes: true })) {
    remaining(deadline);
    if (!entry.isFile() || !/^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.name)) continue;
    const target = join(dir, entry.name);
    if (!existsSync(target)) linkSync(join(scratch, entry.name), target);
  }
  const journal = join(scratch, 'checkout.json');
  if (existsSync(journal)) {
    const { base, candidates } = JSON.parse(readFileSync(journal, 'utf8'));
    const merger = activeMerger ?? dirname(resolve(dir, readFileSync(join(dir, 'gitdir'), 'utf8').trimEnd()));
    if (!recoverCheckout(scratch, merger, base, candidates, activeMerger ? 100 : 5000, deadline)) {
      // Leave the journal and private index intact for the next restart.
      throw new Error('Cannot verify interrupted checkout index');
    }
  }
  renameSync(join(scratch, 'index'), join(dir, 'index'));
}

function sameFile(a: string, b: string): boolean {
  const left = lstatSync(a, { bigint: true, throwIfNoEntry: false });
  const right = lstatSync(b, { bigint: true, throwIfNoEntry: false });
  return !!left?.isFile() && !!right?.isFile() && left.ino !== 0n && left.ino === right.ino && left.dev === right.dev;
}

// Reject unacknowledged transactions early enough for Git to roll back.
// A partial capture must never acknowledge the batch or be replayed at timeout.
function captureBatches(scratch: string, leader: string, deadline: number, budget: { pins: number; exhausted: boolean }, allowCancelled = false): void {
  const checkBudget = () => {
    if (Date.now() >= deadline - 100) {
      budget.exhausted = true;
      throw new DrainTimeout();
    }
  };
  const dir = dirname(scratch);
  let files: string[];
  try {
    files = readdirSync(scratch);
  } catch {
    return; // A missing reservation must not prevent deadline enforcement.
  }
  for (const file of files) {
    if (!/^transaction-\d+\.pending$/.test(file)) continue;
    const pending = join(scratch, file);
    const cancelPath = pending.replace(/pending$/, 'cancel');
    const cancelled = existsSync(cancelPath);
    if (cancelled && !allowCancelled) continue;
    const cancelStat = cancelled ? lstatSync(cancelPath, { bigint: true, throwIfNoEntry: false }) : undefined;
    try {
      checkBudget();
      const common = commonDir(dir);
      // The hook publishes its validated private pin prefix before .pending.
      const prefix = readFileSync(pending.replace(/pending$/, 'writer'), 'utf8');
      if (prefix && prefix !== 'main/' && !/^worktrees\/(?!\.{1,2}\/)[^/\\]+\/$/.test(prefix)) {
        throw new Error('Invalid batch worktree');
      }
      const writer = prefix === 'main/' ? common : prefix ? join(common, prefix) : dir;
      const pseudoPrefix = prefix === 'main/' ? 'common-' : prefix;
      const pin = (source: string, target: string) => {
        if (cancelled) {
          const sourceStat = lstatSync(source, { bigint: true, throwIfNoEntry: false });
          if (!sourceStat?.isFile()) return;
          // A lock created after cancellation belongs to another writer.
          if (cancelStat?.isFile() && sourceStat.mtimeNs > cancelStat.mtimeNs) return;
        }
        if (sameFile(source, target)) return;
        const evidence = join(scratch, 'open', relative(common, source));
        mkdirSync(dirname(target), { recursive: true });
        if (existsSync(evidence)) {
          if (!sameFile(source, evidence) && !cancelled) throw new Error('Batch lock changed before acknowledgement');
          renameSync(evidence, target);
        } else {
          if (existsSync(target)) unlinkSync(target);
          try {
            linkSync(source, target);
          } catch (error) {
            if (cancelled && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
          }
        }
        budget.pins++;
      };
      for (const line of readFileSync(pending, 'utf8').trimEnd().split('\n')) {
        checkBudget();
        const [, , name] = line.split(' ');
        if (operationRefs.includes(name)) {
          // Git may report HEAD alongside the leader without a separate lock.
          const pseudo = join(writer, name + '.lock');
          if (existsSync(pseudo)) pin(pseudo, join(scratch, pseudoPrefix + name + '-pin'));
          continue;
        }
        const privateRef = /^refs\/(bisect|worktree|rewritten)\//.test(name);
        const root = privateRef ? writer : common;
        const lock = checkoutFile(root, name + '.lock');
        if (!lock || !name.startsWith('refs/')) throw new Error('Invalid batch ref');
        if (cancelled && !lstatSync(lock, { throwIfNoEntry: false })) continue;
        pin(lock, join(scratch, privateRef ? prefix : '', name === leader ? 'leader-pin' : name + '.lock'));
        if (name === leader && existsSync(join(writer, 'HEAD.lock')) &&
            (!prefix || readFileSync(join(writer, 'HEAD'), 'utf8').trim() === `ref: ${leader}`)) {
          pin(join(writer, 'HEAD.lock'), join(scratch, pseudoPrefix + 'HEAD-pin'));
        }
      }
      checkBudget();
      if (cancelled) {
        try { unlinkSync(pending); } catch { /* Scratch cleanup will remove it. */ }
        try { unlinkSync(cancelPath); } catch { /* Scratch cleanup will remove it. */ }
      } else {
        renameSync(pending, pending.replace(/pending$/, 'pinned'));
      }
    } catch (error) {
      // Cancel the handoff so the hook rejects and Git rolls back. Keep the
      // metadata when cancellation interrupts capture so timeout cleanup can
      // account for every remaining lock before releasing the reservation.
      try { writeFileSync(cancelPath, ''); } catch { /* The timer still terminates Git. */ }
      if (!(error instanceof DrainTimeout)) {
        try { unlinkSync(pending); } catch { /* Never remove a lock by name alone. */ }
      }
    }
  }
}

function releaseRefPins(scratch: string, deadline: number, dir = dirname(scratch), prefix = 'refs'): void {
  const directory = join(scratch, prefix);
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  const entries = opendirSync(directory);
  try {
    for (let entry; (entry = entries.readSync());) {
      remaining(deadline);
      const name = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) releaseRefPins(scratch, deadline, dir, name);
      if (!entry.isFile() || !name.endsWith('.lock')) continue;
      // Descriptor pins mirror paths relative to the common Git directory.
      const root = /^(open\/|refs\/(bisect|worktree|rewritten)\/)/.test(name) ? dir : commonDir(dir);
      const lock = checkoutFile(root, name.replace(/^open\//, ''));
      const pin = join(scratch, name);
      if (lock && sameFile(pin, lock)) unlinkSync(lock);
      // Consume completed pins so the next claimant resumes at remaining locks.
      unlinkSync(pin);
    }
  } finally {
    entries.closeSync();
  }
}

const ROOT_OPEN_LOCKS = new Set(['shallow.lock', 'packed-refs.lock', 'packed-refs.new']);
const RESERVATION_ENV = 'OMC_DRAIN_RESERVATION';

function isOpenLockPath(path: string): boolean {
  return ROOT_OPEN_LOCKS.has(path) ||
    /^(?:worktrees\/[^/]+\/)?(?:index|(?:logs\/)?(?:HEAD|refs\/.+))\.lock$/.test(path);
}

function openLockPin(scratch: string, path: string): string {
  if (ROOT_OPEN_LOCKS.has(path)) return join(scratch, path);
  if (/^(?:worktrees\/[^/]+\/)?index\.lock$/.test(path)) return join(scratch, dirname(path), 'open-index.lock');
  return join(scratch, 'open', path);
}

function pinOpenLock(scratch: string, lock: string, path: string): void {
  const target = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
  if (!target?.isFile() || !target.ino) return;
  const pin = openLockPin(scratch, path);
  mkdirSync(dirname(pin), { recursive: true });
  if (sameFile(pin, lock)) return;
  if (existsSync(pin)) unlinkSync(pin);
  linkSync(lock, pin);
  const pinned = lstatSync(pin, { bigint: true });
  if (pinned.ino !== target.ino || pinned.dev !== target.dev) unlinkSync(pin);
}

function hasReservationMarker(pid: string, scratch: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/environ`).includes(Buffer.from(`${RESERVATION_ENV}=${scratch}\0`));
  } catch {
    return false;
  }
}

interface TrackedWriter { pid: number; start: string }

// Linux allocates PIDs upwards, so a command's descendants have PIDs above the
// command's own PID. Scanning only that window keeps finish() independent of the
// number of host processes. Returns undefined when a full scan is required.
const RECENT_PID_SCAN_LIMIT = 4096;
export function pidScanRange(since: number, lastPid: number | undefined): string[] | undefined {
  if (lastPid === undefined || !Number.isSafeInteger(since) || since <= 0) return undefined;
  // A PID below the command's own PID means the counter wrapped since it started.
  if (lastPid < since || lastPid - since > RECENT_PID_SCAN_LIMIT) return undefined;
  const ids: string[] = [];
  for (let pid = since; pid <= lastPid; pid++) ids.push(String(pid));
  return ids;
}

// /proc/loadavg field 5 is the most recently allocated PID.
function lastAllocatedPid(): number | undefined {
  try {
    const pid = Number(readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/)[4]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function trackedWriters(scratch: string, since?: number): TrackedWriter[] {
  if (process.platform !== 'linux') return [];
  const writers: TrackedWriter[] = [];
  try {
    const ids = (since === undefined ? undefined : pidScanRange(since, lastAllocatedPid())) ??
      readdirSync('/proc');
    for (const id of ids) {
      if (!/^\d+$/.test(id)) continue;
      try {
        // Reservation-marked shells and helpers can launch Git later; process
        // names such as bash or sleep must not hide them from termination.
        if (!hasReservationMarker(id, scratch)) continue;
        const stat = readFileSync(`/proc/${id}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[0] === 'Z') continue;
        writers.push({ pid: Number(id), start: fields[19] });
      } catch { /* Processes may exit or deny inspection. */ }
    }
  } catch { /* Never prevent cancellation. */ }
  return writers;
}

function signalTrackedWriters(scratch: string, signal: NodeJS.Signals, group?: number): void {
  for (const writer of trackedWriters(scratch)) {
    try {
      const stat = readFileSync(`/proc/${writer.pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      // Group members already received the group signal. A second TERM can
      // interrupt a trap handler that is exec'ing a replacement writer.
      if (group && Number(fields[2]) === group) continue;
      if (fields[0] !== 'Z' && fields[19] === writer.start) process.kill(writer.pid, signal);
    } catch { /* The writer exited or its pid was recycled. */ }
  }
}

function captureDarwinOpenLocks(scratch: string, group: number): void {
  try {
    const common = realpathSync(commonDir(dirname(scratch)));
    const ps = spawnSync('ps', ['-axo', 'pid=,pgid=,comm='], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 2000, windowsHide: true,
    });
    if (ps.status !== 0 || !ps.stdout) return;
    for (const line of ps.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (!match || Number(match[2]) !== group || basename(match[3]) !== 'git') continue;
      const lsof = spawnSync('/usr/sbin/lsof', ['-nP', '-p', match[1], '-F', 'pafni'], {
        encoding: 'utf8', timeout: 2000, windowsHide: true,
      });
      if (lsof.status !== 0 && !lsof.stdout) continue;
      let mode = '';
      let name = '';
      let inode = '';
      const flush = () => {
        if ((mode.includes('w') || mode.includes('u')) && name.startsWith(common + sep)) {
          const path = name.slice(common.length + 1);
          if (isOpenLockPath(path) && checkoutFile(common, path) === name) {
            try {
              const target = lstatSync(name, { bigint: true, throwIfNoEntry: false });
              if (target?.isFile() && target.ino && (!inode || BigInt(inode) === target.ino)) {
                pinOpenLock(scratch, name, path);
              }
            } catch { /* One descriptor can close while others still need pinning. */ }
          }
        }
        mode = '';
        name = '';
        inode = '';
      };
      for (const field of lsof.stdout.split('\n')) {
        const kind = field[0];
        const value = field.slice(1);
        if (kind === 'f') flush();
        else if (kind === 'a') mode = value;
        else if (kind === 'n') name = value;
        else if (kind === 'i') inode = value;
      }
      flush();
    }
  } catch { /* Never prevent cancellation or remove an unverifiable lock. */ }
}

// Fetch during pack transfer and nested add during filtering hold locks
// before any hook can pin them. Require a writable descriptor in our Git group.
function captureOpenLocks(scratch: string, group: number): void {
  if (process.platform === 'darwin') {
    captureDarwinOpenLocks(scratch, group);
    return;
  }
  if (process.platform !== 'linux') return;
  try {
    const common = realpathSync(commonDir(dirname(scratch)));
    for (const id of readdirSync('/proc')) {
      if (!/^\d+$/.test(id)) continue;
      const proc = `/proc/${id}`;
      try {
        const stat = readFileSync(`${proc}/stat`, 'utf8');
        if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) !== group &&
            !hasReservationMarker(id, scratch)) continue;
        for (const fd of readdirSync(`${proc}/fd`)) {
          try {
            // Discover linked indexes from descriptors without scanning every worktree.
            const lock = readlinkSync(`${proc}/fd/${fd}`);
            if (!lock.startsWith(common + sep)) continue;
            const path = lock.slice(common.length + 1);
            // Reflog expiry, shallow fetch and pack-refs hold locks before hooks.
            if (!isOpenLockPath(path)) continue;
            if (checkoutFile(common, path) !== lock) continue;
            const target = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
            if (!target?.isFile() || !target.ino) continue;
            const open = statSync(`${proc}/fd/${fd}`, { bigint: true, throwIfNoEntry: false });
            if (open?.ino !== target.ino || open.dev !== target.dev) continue;
            const flags = /^flags:\s+([0-7]+)/m.exec(readFileSync(`${proc}/fdinfo/${fd}`, 'utf8'));
            if (!flags || !(parseInt(flags[1], 8) & 3)) continue;
            pinOpenLock(scratch, lock, path);
          } catch {
            // One descriptor can close while others still need pinning.
          }
        }
      } catch {
        // Processes may exit or deny inspection.
      }
    }
  } catch {
    // Never prevent cancellation or remove an unverifiable lock.
  }
}

// The exclusive link to our owner record reserves Git's index.lock name.
function releaseReservation(scratch: string, leaderLock?: string, deadline = Infinity): void {
  const owner = join(scratch, 'owner');
  const lock = join(dirname(scratch), 'index.lock');
  if (sameFile(owner, lock)) {
    if (leaderLock) {
      releaseNestedIndex(scratch, commonDir(dirname(scratch)));
      releaseRefPins(scratch, deadline);
      remaining(deadline);
      for (const name of ['packed-refs.new', 'packed-refs.lock', 'shallow.lock']) {
        const path = join(commonDir(dirname(scratch)), name);
        if (sameFile(join(scratch, name), path)) unlinkSync(path);
      }
      if (sameFile(join(scratch, 'leader-pin'), leaderLock)) unlinkSync(leaderLock);
      const common = commonDir(dirname(scratch));
      releaseRefPins(scratch, deadline, realpathSync(common), 'open');
      const mainIndexLock = join(common, 'index.lock');
      if (sameFile(join(scratch, 'open-index.lock'), mainIndexLock)) unlinkSync(mainIndexLock);
      releaseRefPins(join(scratch, 'main'), deadline, common);
      const releasePseudo = (pins: string, dir: string, prefix = '') => {
        for (const name of operationRefs) {
          const path = join(dir, name + '.lock');
          if (sameFile(join(pins, prefix + name + '-pin'), path)) unlinkSync(path);
        }
      };
      releasePseudo(scratch, dirname(scratch));
      releasePseudo(scratch, common, 'common-');
      const worktrees = join(scratch, 'worktrees');
      if (lstatSync(worktrees, { throwIfNoEntry: false })?.isDirectory()) {
        for (const entry of readdirSync(worktrees, { withFileTypes: true })) {
          remaining(deadline);
          if (!entry.isDirectory()) continue;
          const pins = join(worktrees, entry.name);
          const dir = join(common, 'worktrees', entry.name);
          const indexLock = checkoutFile(common, `worktrees/${entry.name}/index.lock`);
          if (indexLock) releaseNestedIndex(pins, dir);
          if (indexLock && sameFile(join(pins, 'open-index.lock'), indexLock)) unlinkSync(indexLock);
          releaseRefPins(pins, deadline, dir);
          releasePseudo(pins, dir);
        }
      }
    }
    unlinkSync(lock);
  }
  rmSync(scratch, { recursive: true, force: true });
}

function commonDir(dir: string): string {
  return resolve(dir, readFileSync(join(dir, 'commondir'), 'utf8').trim());
}

export function recoverDrainReservation(dir: string, leaderRef: string, deadline = Infinity): void {
  const lock = join(dir, 'index.lock');
  const stat = lstatSync(lock, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink < 2 || stat.size > 1024) return;
  try {
    const owner = JSON.parse(readFileSync(lock, 'utf8'));
    const { host, name } = owner;
    if (host !== hostname() || !/^omc-drain-[a-zA-Z0-9]{6}$/.test(name)) return;
    const scratch = join(dir, name);
    if (!lstatSync(scratch).isDirectory() || !sameFile(join(scratch, 'owner'), lock)) return;
    if (!sameFile(join(scratch, 'deferred'), lock) && !reservationExited(owner)) return;
    // A detached POSIX group or the Windows Job host can outlive the runtime.
    const child = join(scratch, 'git-pid');
    const prior = readdirSync(scratch).find(name => name.startsWith('recovering-'));
    if (prior) {
      const match = /^recovering-(\d+)(?:\.([\w-]+))?$/.exec(prior);
      if (!match || !reservationExited({
        pid: Number(match[1]),
        process_started_at: match[2] && Buffer.from(match[2], 'base64url').toString(),
      })) return;
    }
    const source = prior ? join(scratch, prior) : child;
    if (!reservationExited(JSON.parse(readFileSync(source, 'utf8')), process.platform !== 'win32')) return;
    // Rename atomically elects one restart without destroying the Git PID.
    // A later restart can take over if this process dies during pin cleanup.
    const identity = currentStrictProcessStartIdentity();
    const suffix = identity ? '.' + Buffer.from(identity).toString('base64url') : '';
    const claim = join(scratch, `recovering-${process.pid}${suffix}`);
    renameSync(source, claim);
    try {
      remaining(deadline);
      if (existsSync(join(scratch, 'index'))) recoverDrainIndex(scratch, dir, undefined, deadline);
      releaseReservation(scratch, join(commonDir(dir), leaderRef + '.lock'), deadline);
    } catch (error) {
      renameSync(claim, child); // Allow a retry in this same runtime.
      throw error;
    }
  } catch (error) {
    if (error instanceof DrainTimeout) throw error;
    // An unrecognized lock or an unverifiable owner is never ours to remove.
  }
}

// Never follow a directory symlink out of the merger when inspecting an
// incoming Git path. A blocked path cannot be a new checkout file.
function checkoutFile(root: string, name: string): string | undefined {
  const parts = name.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' ||
      (process.platform === 'win32' && /[\\:]/.test(part)))) return;
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return;
  }
  return join(root, name);
}

// A cancelled smudge can leave new files on disk before Git installs the
// index. Move those paths out of the way, retaining any concurrent edits.
function setAsideCheckout(merger: string, additions: string[], deadline: number): void {
  let saved: string | undefined;
  for (const name of additions) {
    remaining(deadline);
    const path = checkoutFile(merger, name);
    if (!path) continue;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() && !stat?.isSymbolicLink()) continue;
    saved ??= mkdtempSync(merger + '-interrupted-');
    const target = join(saved, name);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(path, target);
  }
  if (saved) console.warn(`[team/merge-orchestrator] Interrupted checkout files preserved in ${saved}`);
}

function recoverCheckout(scratch: string, merger: string, base: string, candidates: string[], timeout: number, deadline: number): boolean {
  // Refreshing stat data may rewrite the index before checkout. For sets too
  // large for Windows argv, query additions relative to the verified base.
  const query = Buffer.byteLength(candidates.join('\0')) + candidates.length * 3 < 24_000
    ? ['--literal-pathspecs', 'ls-files', '-z', '--', ...candidates]
    : ['diff-index', '--cached', '--no-renames', '--name-only', '--diff-filter=A', '-z', base, '--'];
  const files = spawnSync('git', ['-c', 'core.fsmonitor=false', ...query], {
    cwd: merger, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_INDEX_FILE: join(scratch, 'index') },
    encoding: 'utf8', windowsHide: true, timeout: Math.min(timeout, remaining(deadline)), killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (files.error || files.status !== 0) return false;
  const tracked = new Set(files.stdout.split('\0'));
  setAsideCheckout(merger, candidates.filter(name => !tracked.has(name)), deadline);
  return true;
}

/** Drain serializes Git commands. One timer covers both the mutex wait and every child. */
export function createDrainGit(deadline: number, mergerPath: string, leaderRef: string) {
  const automaticTrace2 = /^(?:0|false|off|no|)$/i.test(process.env.GIT_TRACE2 ?? '');
  // Use a real file instead of /dev/null: MSYS shell path conversion turns
  // /dev/null into the reserved device name 'nul', which Git warns about.
  const trace2Target = join(tmpdir(), `omc-drain-trace2-${process.pid}-${randomUUID()}.log`);
  // Git appends to this file. Reset it before every child so a long drain
  // never accumulates trace output across commands.
  const resetTrace2Target = () => {
    try {
      rmSync(trace2Target, { force: true });
    } catch {
      // Trace output is diagnostic only; never block drain progress on it.
    }
  };
  const env = {
    ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    // Trace2 exports the actual command hierarchy to reference hooks.
    GIT_TRACE2: automaticTrace2 ? trace2Target : process.env.GIT_TRACE2,
    OMC_DRAIN_PARENT_CONFIG: process.env.GIT_CONFIG_PARAMETERS,
  };
  let leaderLock: string | undefined;
  let scratch: string | undefined;
  let additions: string[] = [];
  let checkoutBase = '';
  let active: ChildProcessWithoutNullStreams | undefined;
  let finishTimeout: (() => void) | undefined;
  let unverifiedGroup = false;
  let windows: ReturnType<typeof startWindowsDrainGit> | undefined;
  let expired = false;
  let terminationDeadline = Infinity;
  const cleanup = { pins: 0, exhausted: false };
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<'drain-timeout'>(resolve => {
    timer = setTimeout(() => {
      expired = true;
      if (windows) {
        void windows.stop().then(() => resolve('drain-timeout'));
        return;
      }
      if (!active?.pid) return resolve('drain-timeout');
      const child = active;
      const pid = active.pid;
      if (scratch) captureOpenLocks(scratch, pid);
      // Let Git remove its index lock. Hooks can close their pipes and ignore TERM,
      // so finish the group even when Git exits before the escalation timer.
      const force = () => {
        // TERM handlers can start new writers during the grace period.
        if (scratch) {
          captureBatches(scratch, leaderRef, Math.max(deadline, Date.now() + 250), cleanup, true);
          captureOpenLocks(scratch, pid);
        }
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // The detached group may already be gone. Never signal a recycled PID.
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        if (scratch) signalTrackedWriters(scratch, 'SIGKILL', pid);
      };
      if (child.exitCode === null && child.signalCode === null) void killProcessTree(pid, 'SIGTERM');
      else force();
      if (scratch) signalTrackedWriters(scratch, 'SIGTERM', pid);
      // An overdue finish retry can run before an overdue escalation. Only
      // start the reap window once SIGKILL has actually been dispatched.
      const escalation = setTimeout(() => {
        force();
        terminationDeadline = Date.now() + 50;
      }, 50);
      child.stdout.destroy();
      child.stderr.destroy();
      finishTimeout = () => {
        clearTimeout(escalation);
        resolve('drain-timeout');
      };
    }, Math.max(0, deadline - Date.now()));
    timer.unref();
  });

  async function run(cwd: string, args: string[], input?: string, proxy?: ReturnType<typeof installDrainHooks>): Promise<string> {
    if (expired || Date.now() >= deadline) throw new DrainTimeout();
    resetTrace2Target();
    const indexDir = cwd === mergerPath ? scratch : undefined;
    // Keep the real Git directory for conditional settings. Only the index is private.
    // Automatic maintenance can start untracked pack-refs writers during fetch or merge.
    const argv = ['-c', 'maintenance.auto=false'];
    if (indexDir) argv.push('-c', 'submodule.recurse=false');
    // A rejecting hook can enable a new monitor. Neither diagnosis nor
    // rollback should call it while handling the original failure.
    if (['diff', 'diff-index', 'diff-files', 'status'].includes(args[0]) ||
        (args[0] === 'merge' && args[1] === '--abort')) argv.push('-c', 'core.fsmonitor=false');
    if (proxy) argv.push('-c', 'include.path=' + proxy.scope);
    // Both the legacy conflict preview and checkout recovery can list more
    // paths than the runners' bounded stdout. Git commands run serially.
    const paths = indexDir && args[0] === 'diff' && ['--name-only', '--name-status'].includes(args[1])
      ? join(indexDir, 'diff-paths') : undefined;
    if (paths) argv.push('diff', `--output=${paths.split(sep).join('/')}`, ...args.slice(1));
    else argv.push(...args);
    try {
      const { status, stdout } = process.platform === 'win32'
        ? await (windows ??= startWindowsDrainGit(env)).run(cwd, argv, input, indexDir, scratch)
        : await runPosix(cwd, argv, input, indexDir, proxy?.bin, proxy ? scratch : indexDir);
      if (cleanup.exhausted || Date.now() >= deadline) throw new DrainTimeout();
      if (status !== 0) {
        throw Object.assign(new Error(`git ${args[0]} exited ${status}`), { status, stdout });
      }
      return (paths ? readFileSync(paths, 'utf8') : stdout).trimEnd();
    } catch (err) {
      if (expired) throw new DrainTimeout();
      throw err;
    }
  }

  function runPosix(cwd: string, args: string[], input?: string, indexDir?: string, transportBin?: string, registration?: string) {
    return new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
      // Register the detached group before Git can write. If the runtime
      // died before registration, do not start work after a restart took over.
      // The shell execs Git in place and passes every Git argument verbatim.
      // Local fetch strips Git config overrides before launching upload-pack.
      // Put the scoped writer shim ahead of Git's own PATH prefix, keeping
      // the real exec directory available for installed transport helpers.
      const launch = `read -r ready && [ "$ready" = registered ] || exit 1
${transportBin ? `export OMC_DRAIN_EXEC_PATH="$(git --exec-path)"
export PATH="$OMC_DRAIN_EXEC_PATH:$PATH"
export GIT_EXEC_PATH=${shellQuote(transportBin)}` : ''}
exec git "$@"`;
      // Worker audits use their real index, but their filters can still write refs.
      const childEnv = scratch ? { ...env, [RESERVATION_ENV]: scratch } : env;
      const child = spawn(registration ? '/bin/sh' : 'git', registration
        ? ['-c', launch, 'omc-drain', ...args]
        : args, {
        cwd, windowsHide: true, detached: true,
        env: indexDir ? { ...childEnv, GIT_INDEX_FILE: join(indexDir, 'index') } : childEnv,
      });
      active = child;
      let stdout = '';
      let overflow = false;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (stdout.length + chunk.length > 1024 * 1024) overflow = true;
        else if (!overflow) stdout += chunk;
      });
      child.stderr.resume();
      let failure: Error | undefined;
      child.once('error', err => { failure = err; });
      child.stdin.on('error', err => { failure = err; });
      try {
        if (registration && child.pid) {
          registerWriter(registration, child.pid);
          child.stdin.write('registered\n');
        }
        child.stdin.end(input);
      } catch (err) {
        failure = err as Error;
        child.stdin.end();
      }
      // Redirected hook children can survive close. Keep the group registered
      // (including git-pid for restart) until no writer can still be running.
      const finish = (status: number | null) => {
        const writersAlive = Boolean((child.pid && !exited(child.pid, true)) ||
          (scratch && trackedWriters(scratch, child.pid).length > 0));
        if (writersAlive) {
          if (Date.now() < terminationDeadline) {
            setTimeout(() => finish(status), 10);
            return;
          }
          unverifiedGroup = true;
        }
        active = undefined;
        finishTimeout?.();
        if (failure) return reject(failure);
        if (overflow) return reject(new Error(`git ${args[0]} output too large`));
        resolve({ status, stdout });
      };
      child.once('close', finish);
    });
  }

  async function prepareCheckout(leaderSha: string, tree: string | undefined, workerSha: string): Promise<void> {
    if (!scratch) return;
    // A configured strategy (e.g. resolve) may keep worker paths which
    // merge-tree relocated under a directory rename.
    const candidates = new Set<string>();
    for (const tip of tree ? [tree, workerSha] : [workerSha]) {
      const names = await run(mergerPath, [
        'diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', leaderSha, tip, '--',
      ]);
      for (const name of names.split('\0')) {
        if (Date.now() >= deadline) throw new DrainTimeout();
        if (name) candidates.add(name);
      }
    }
    if (!tree) await addDirectoryRenameCandidates(run, mergerPath, leaderSha, workerSha, candidates, deadline);
    await addSubtreeCandidates(run, mergerPath, leaderRef, leaderSha, workerSha, candidates, deadline);
    checkoutBase = leaderSha;
    additions = [...candidates];
  }

  function emptyDirectoryTree(path: string): boolean {
    if (Date.now() >= deadline) throw new DrainTimeout();
    return readdirSync(path, { withFileTypes: true }).every(entry =>
      entry.isDirectory() && emptyDirectoryTree(join(path, entry.name)));
  }

  const git: DrainGit = async (cwd, ...args) => {
    const audit = args[0] === 'status';
    if (!scratch && (audit || (cwd === mergerPath && (args[0] === 'reset' || args[0] === 'read-tree')))) {
      const dir = await run(mergerPath, ['rev-parse', '--absolute-git-dir']);
      const common = commonDir(dir);
      recoverDrainReservation(dir, leaderRef, deadline);
      remaining(deadline);
      const temp = mkdtempSync(join(dir, 'omc-drain-'));
      try {
        const owner = join(temp, 'owner');
        const process_started_at = windows?.runtimeStart ?? currentStrictProcessStartIdentity();
        writeFileSync(owner, JSON.stringify({ host: hostname(), pid: process.pid, process_started_at, name: basename(temp) }));
        registerWriter(temp, windows?.pid ?? process.pid, windows ? windows.hostStart : process_started_at);
        linkSync(owner, join(dir, 'index.lock'));
        // Recovery must never publish a copy interrupted by a runtime crash.
        copyFileSync(join(dir, 'index'), join(temp, 'index.lock'));
        renameSync(join(temp, 'index.lock'), join(temp, 'index'));
        leaderLock = join(common, leaderRef + '.lock');
        scratch = temp;
      } catch (err) {
        releaseReservation(temp);
        throw err;
      }
      // A drain that hit its limit mid-merge leaves MERGE_HEAD in the reused merger.
      if (existsSync(join(dir, 'MERGE_HEAD'))) {
        try {
          await git(mergerPath, 'merge', '--abort');
        } catch (err) {
          if (err instanceof DrainTimeout) throw err;
        }
      }
    }
    if (!scratch || !leaderLock || (!audit && (cwd !== mergerPath || !['reset', 'read-tree', 'checkout', 'merge', 'merge-tree', 'fetch', 'diff-files', 'diff'].includes(args[0])))) {
      return run(cwd, args);
    }

    // Index hooks, preview drivers and diagnostic diff clean filters can launch ref writers. A prior command can change the hook directory
    // or install new hooks in place, so the proxy belongs to one Git invocation.
    const hooks = resolve(cwd, await run(cwd, ['rev-parse', '--git-path', 'hooks/']));
    const proxy = installDrainHooks(commonDir(dirname(scratch)), hooks, scratch, leaderRef, leaderLock, trace2Target);
    const indexDir = scratch;
    const invoke = async () => {
      const batches = setInterval(() => {
        // TERM handlers and closing hooks can publish late batches during the grace period.
        captureBatches(indexDir, leaderRef, expired ? Math.max(deadline, Date.now() + 250) : deadline, cleanup, expired);
      }, 10);
      try {
        return await run(cwd, args, undefined, proxy);
      } finally {
        clearInterval(batches);
      }
    };
    if (args[0] === 'merge' && args[1] === '--no-ff') {
      const replaceable = additions.filter(name => {
        if (Date.now() >= deadline) throw new DrainTimeout();
        const path = checkoutFile(cwd, name);
        if (!path) return false;
        const stat = lstatSync(path, { throwIfNoEntry: false });
        // Git can replace a tree containing directories only, but not user files.
        return !stat || (stat.isDirectory() && emptyDirectoryTree(path));
      });
      if (replaceable.length) {
        const journal = join(indexDir, 'checkout.json');
        writeFileSync(journal + '.tmp', JSON.stringify({ base: checkoutBase, candidates: replaceable }));
        renameSync(journal + '.tmp', journal);
        try {
          return await invoke();
        } finally {
          if (!expired) unlinkSync(journal);
        }
      }
    }
    return invoke();
  };

  async function dispose(): Promise<void> {
    clearTimeout(timer);
    if (windows) await windows.stop();
    resetTrace2Target();
    if (!scratch || active) return;
    // A writer killed with the group can remain visible briefly after SIGKILL.
    // Wait for it to disappear so a loaded host does not keep the reservation.
    if (unverifiedGroup) {
      for (let i = 0; i < 50 && trackedWriters(scratch).length > 0; i++) {
        await new Promise<void>(resolve => setTimeout(resolve, 10));
      }
      if (trackedWriters(scratch).length > 0) return;
    }
    try {
      const dir = dirname(scratch);
      if (!sameFile(join(scratch, 'owner'), join(dir, 'index.lock'))) return;
      // Settle any handoff whose capture was interrupted before the reservation
      // is released. Cancelled transactions may already have lost locks to a
      // concurrent Git rollback, so pin every lock that still exists.
      const settledBatches = readdirSync(scratch).some(name => /^transaction-\d+\.pending$/.test(name));
      if (settledBatches) {
        captureBatches(scratch, leaderRef, Infinity, cleanup, true);
      }
      // Large batches can take longer to unlink than the entire reap window.
      // Leave ownership intact for restart rather than walking the pin tree
      // after the shutdown deadline. Small batches still release immediately.
      if (cleanup.pins > 4096 && (cleanup.exhausted || Date.now() >= deadline)) {
        linkSync(join(scratch, 'owner'), join(scratch, 'deferred'));
        return;
      }
      // Bound the whole journal walk, not just the Git index probe.
      recoverDrainIndex(scratch, dir, mergerPath, Date.now() + 200);
      // Closing a Windows Job also kills redirected writers after Git exits normally.
      releaseReservation(scratch, expired || windows || cleanup.exhausted || settledBatches ? leaderLock : undefined);
    } catch (error) {
      try {
        const owner = join(scratch, 'owner');
        if (sameFile(owner, join(dirname(scratch), 'index.lock'))) linkSync(owner, join(scratch, 'deferred'));
      } catch (deferError) {
        console.warn('[team/merge-orchestrator] Cannot defer drain recovery:', deferError);
      }
      console.warn('[team/merge-orchestrator] Drain reservation cleanup failed:', error);
    }
  }

  return { deadline, git, run, timeout, prepareCheckout, dispose };
}
