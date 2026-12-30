import { spawnSync as nodeSpawnSync } from 'node:child_process';
import {
  existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, statSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { checkoutFile, commonDir, DrainTimeout, openLockIdentities, processTreePids, sameFile, type PinBudget } from './drain-batch.js';
import { parseBatchTransactions, preparedTransaction, readFileWithBudget } from './drain-batch-journal.js';

const ROOT_OPEN_LOCKS = new Set(['shallow.lock', 'packed-refs.lock', 'packed-refs.new']);

export const DARWIN_CAPTURE_BUDGET_MS = 250;
export const RESERVATION_ENV = 'OMC_DRAIN_RESERVATION';

export interface PlatformProbeOptions {
  platform?: NodeJS.Platform;
  spawnSync?: typeof nodeSpawnSync;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  now?: () => number;
  budgetMs?: number;
  probeTimeoutMs?: number;
  psTimeoutMs?: number;
}

export interface TrackedWriter { pid: number; start: string; group?: number }

function hasReservationMarker(pid: string, scratch: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/environ`).includes(Buffer.from(`${RESERVATION_ENV}=${scratch}\0`));
  } catch {
    return false;
  }
}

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

function markerPattern(scratch: string): RegExp {
  const escaped = scratch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)${RESERVATION_ENV}=${escaped}(?:\\s|$)`);
}

function trackedDarwinWriters(scratch: string, probes: PlatformProbeOptions): TrackedWriter[] {
  const spawn = probes.spawnSync ?? nodeSpawnSync;
  const writers: TrackedWriter[] = [];
  try {
    const ps = spawn('ps', ['-eww', '-axo', 'pid=,pgid=,stat=,command='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: probes.psTimeoutMs ?? DARWIN_CAPTURE_BUDGET_MS,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (ps.status !== 0 || !ps.stdout) return writers;
    const marker = markerPattern(scratch);
    for (const line of ps.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!match || match[3].startsWith('Z') || !marker.test(match[4])) continue;
      writers.push({ pid: Number(match[1]), start: '', group: Number(match[2]) });
    }
  } catch { /* Never prevent cancellation. */ }
  return writers;
}

// Reservation-marked shells and helpers can launch Git later; process names
// such as bash or sleep must not hide them from termination.
export function trackedWriters(scratch: string, since?: number, probes: PlatformProbeOptions = {}): TrackedWriter[] {
  const platform = probes.platform ?? process.platform;
  if (platform === 'darwin') return trackedDarwinWriters(scratch, probes);
  if (platform !== 'linux') return [];
  const writers: TrackedWriter[] = [];
  try {
    const ids = (since === undefined ? undefined : pidScanRange(since, lastAllocatedPid())) ??
      readdirSync('/proc');
    for (const id of ids) {
      if (!/^\d+$/.test(id)) continue;
      try {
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

export function signalTrackedWriters(
  scratch: string, signal: NodeJS.Signals, group?: number, probes: PlatformProbeOptions = {},
): void {
  const platform = probes.platform ?? process.platform;
  const kill = probes.kill ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  for (const writer of trackedWriters(scratch, undefined, probes)) {
    try {
      if (platform === 'darwin') {
        // Group members already received the group signal. A second TERM can
        // interrupt a trap handler that is exec'ing a replacement writer.
        if (group !== undefined && writer.group === group) continue;
        kill(writer.pid, signal);
        continue;
      }
      if (platform !== 'linux') continue;
      const stat = readFileSync(`/proc/${writer.pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (group && Number(fields[2]) === group) continue;
      if (fields[0] !== 'Z' && fields[19] === writer.start) kill(writer.pid, signal);
    } catch { /* The writer exited or its pid was recycled. */ }
  }
}

function isOpenLockPath(path: string): boolean {
  return ROOT_OPEN_LOCKS.has(path) ||
    /^(?:worktrees\/[^/]+\/)?(?:index|(?:logs\/)?(?:HEAD|refs\/.+))\.lock$/.test(path);
}

function openLockPin(scratch: string, path: string): string {
  if (ROOT_OPEN_LOCKS.has(path)) return join(scratch, path);
  if (/^(?:worktrees\/[^/]+\/)?index\.lock$/.test(path)) return join(scratch, dirname(path), 'open-index.lock');
  return join(scratch, 'open', path);
}

interface LockIdentity { dev: bigint; ino: bigint }

function pinOpenLock(scratch: string, lock: string, path: string, expected: LockIdentity): void {
  if (!expected.ino) return;
  const target = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
  if (!target?.isFile() || target.ino !== expected.ino || target.dev !== expected.dev) return;
  const pin = openLockPin(scratch, path);
  mkdirSync(dirname(pin), { recursive: true });
  if (sameFile(pin, lock)) return;
  if (existsSync(pin)) unlinkSync(pin);
  linkSync(lock, pin);
  const pinned = lstatSync(pin, { bigint: true, throwIfNoEntry: false });
  if (!pinned?.isFile() || pinned.ino !== expected.ino || pinned.dev !== expected.dev) {
    try { unlinkSync(pin); } catch { /* The pin may already be gone. */ }
  }
}

function captureDarwinOpenLocks(scratch: string, group: number, probes: PlatformProbeOptions): void {
  const spawn = probes.spawnSync ?? nodeSpawnSync;
  const now = probes.now ?? Date.now;
  const deadline = now() + Math.max(0, probes.budgetMs ?? DARWIN_CAPTURE_BUDGET_MS);
  const probeLimit = probes.probeTimeoutMs ?? 2000;
  const timeLeft = () => Math.max(1, Math.min(probeLimit, deadline - now()));
  try {
    const common = realpathSync(commonDir(dirname(scratch)));
    const ps = spawn('ps', ['-axo', 'pid=,pgid=,comm='], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: timeLeft(), windowsHide: true,
    });
    if (ps.status !== 0 || !ps.stdout) return;
    for (const line of ps.stdout.split('\n')) {
      if (now() >= deadline) return;
      const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (!match || Number(match[2]) !== group || basename(match[3]) !== 'git') continue;
      if (now() >= deadline) return;
      const lsof = spawn('/usr/sbin/lsof', ['-nP', '-p', match[1], '-F', 'pafni'], {
        encoding: 'utf8', timeout: timeLeft(), windowsHide: true,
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
                pinOpenLock(scratch, name, path, { dev: target.dev, ino: target.ino });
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
export function captureOpenLocks(scratch: string, group: number, probes: PlatformProbeOptions = {}): void {
  const platform = probes.platform ?? process.platform;
  if (platform === 'darwin') {
    captureDarwinOpenLocks(scratch, group, probes);
    return;
  }
  if (platform !== 'linux') return;
  try {
    const common = realpathSync(commonDir(dirname(scratch)));
    for (const id of readdirSync('/proc')) {
      if (!/^\d+$/.test(id)) continue;
      const proc = `/proc/${id}`;
      try {
        const stat = readFileSync(`${proc}/stat`, 'utf8');
        if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) !== group &&
            !readFileSync(`${proc}/environ`).includes(Buffer.from(`${RESERVATION_ENV}=${scratch}\0`))) continue;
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
            pinOpenLock(scratch, lock, path, { dev: open.dev, ino: open.ino });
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

function procDescendants(root: number): number[] {
  return processTreePids(root);
}

interface GitInvocation {
  command: string;
  args: string[];
  globalArgs: string[];
  configs: string[];
}

function parseGitInvocation(argv: string[]): GitInvocation | undefined {
  const globalArgs: string[] = [];
  const configs: string[] = [];
  for (let index = 1; index < argv.length;) {
    const arg = argv[index];
    if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree' ||
        arg === '--namespace' || arg === '--config-env' || arg === '--super-prefix' || arg === '--exec-path') {
      const value = argv[index + 1];
      if (value === undefined) return undefined;
      globalArgs.push(arg, value);
      if (arg === '-c') configs.push(value);
      index += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      globalArgs.push(arg);
      index++;
      continue;
    }
    return { command: arg, args: argv.slice(index + 1), globalArgs, configs };
  }
  return undefined;
}

function parseUpdateRefArgs(args: string[]): { stdin: boolean; nul: boolean; deleteMode: boolean; noDeref: boolean; positional: string[] } {
  let stdin = false;
  let nul = false;
  let deleteMode = false;
  let noDeref = false;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '-d') deleteMode = true;
    else if (arg === '-m') index++;
    else if (arg === '--') { positional.push(...args.slice(index + 1)); break; }
    else if (arg === '--stdin') stdin = true;
    else if (arg === '--no-deref') noDeref = true;
    else if (arg === '-z') nul = true;
    else if (arg.startsWith('-')) continue;
    else positional.push(arg);
  }
  return { stdin, nul, deleteMode, noDeref, positional };
}

const CHILD_GIT_LOCATION_ENV = new Set([
  'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM',
]);

function childGitContext(pid: number): { executable: string; cwd: string; env: NodeJS.ProcessEnv } | undefined {
  let executable: string;
  let cwd: string;
  try {
    executable = readlinkSync(`/proc/${pid}/exe`);
    cwd = readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return undefined;
  }
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const key of CHILD_GIT_LOCATION_ENV) delete env[key];
  try {
    for (const entry of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
      const separator = entry.indexOf('=');
      if (separator <= 0) continue;
      const key = entry.slice(0, separator);
      if (CHILD_GIT_LOCATION_ENV.has(key)) env[key] = entry.slice(separator + 1);
    }
  } catch { /* Use the drain environment. */ }
  return { executable, cwd, env };
}

// /proc/<pid>/cwd already reflects every -C option the child applied. Git
// resolves other path options from that final cwd, so replaying -C from there
// would apply the directory change twice.
function replayGlobalArgs(globalArgs: string[]): string[] {
  const replayed: string[] = [];
  for (let index = 0; index < globalArgs.length; index++) {
    const arg = globalArgs[index];
    if (arg === '-C') {
      index++;
      continue;
    }
    if (arg.startsWith('-C') && !arg.startsWith('--')) continue;
    replayed.push(arg);
  }
  return replayed;
}

function resolveChildCommonDir(pid: number, globalArgs: string[], deadline: number): string | undefined {
  const timeout = Math.min(500, Math.floor(deadline - Date.now()));
  if (timeout <= 0) return undefined;
  const context = childGitContext(pid);
  if (!context) return undefined;
  const result = nodeSpawnSync(context.executable, [...replayGlobalArgs(globalArgs), 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: context.cwd, env: context.env, encoding: 'utf8', timeout, windowsHide: true,
  });
  const dir = result.status === 0 ? result.stdout.trim() : '';
  return dir ? resolve(context.cwd, dir) : undefined;
}

function resolveChildGitDir(pid: number, globalArgs: string[], deadline: number): string | undefined {
  const timeout = Math.min(500, Math.floor(deadline - Date.now()));
  if (timeout <= 0) return undefined;
  const context = childGitContext(pid);
  if (!context) return undefined;
  const result = nodeSpawnSync(context.executable, [...replayGlobalArgs(globalArgs), 'rev-parse', '--path-format=absolute', '--git-dir'], {
    cwd: context.cwd, env: context.env, encoding: 'utf8', timeout, windowsHide: true,
  });
  const dir = result.status === 0 ? result.stdout.trim() : '';
  return dir ? resolve(context.cwd, dir) : undefined;
}

interface HeadPinContext { writer: string; pseudoPrefix: string }

// Map a child's worktree git dir onto the pin layout releaseReservation()
// cleans: common-, worktrees/<name>/ and the drain worktree's bare prefix.
function childHeadPinContext(gitDir: string, common: string, drainDir: string): HeadPinContext | undefined {
  try {
    const realGitDir = realpathSync(gitDir);
    const realCommon = realpathSync(common);
    const realDrain = realpathSync(drainDir);
    if (realGitDir === realCommon) return { writer: common, pseudoPrefix: 'common-' };
    if (realGitDir === realDrain) return { writer: drainDir, pseudoPrefix: '' };
    if (dirname(realGitDir) === join(realCommon, 'worktrees')) {
      const name = basename(realGitDir);
      if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) return undefined;
      return { writer: join(common, 'worktrees', name), pseudoPrefix: `worktrees/${name}/` };
    }
  } catch { /* An unresolved worktree is not safe to pin. */ }
  return undefined;
}

const MAX_HEAD_SYMLINKS = 8;

type RefFile =
  | { kind: 'content'; content: string }
  | { kind: 'target'; target: string }
  | { kind: 'missing' }
  | { kind: 'error' };

// Git stores symrefs as `ref: <name>` files or, with core.preferSymlinkRefs,
// as native symlinks whose target names a ref in the shared store. Resolve
// native symlinks by that ref name so a linked worktree does not follow the
// link relative to its own private git directory.
function readRefFile(path: string): RefFile {
  let stat;
  try {
    stat = lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return { kind: 'error' };
  }
  if (!stat) return { kind: 'missing' };
  try {
    if (stat.isSymbolicLink()) return { kind: 'target', target: readlinkSync(path) };
    if (!stat.isFile()) return { kind: 'error' };
    return { kind: 'content', content: readFileSync(path, 'utf8') };
  } catch {
    return { kind: 'error' };
  }
}

// Follow HEAD in the child's worktree. Empty means detached HEAD. Undefined
// means the chain could not be verified, so no lock may be claimed.
function resolveHeadChain(writer: string, common: string): string[] | undefined {
  const head = checkoutFile(writer, 'HEAD');
  if (!head) return undefined;
  const headData = readRefFile(head);
  if (headData.kind === 'missing' || headData.kind === 'error') return undefined;
  let content = headData.kind === 'content' ? headData.content : '';
  let nextTarget = headData.kind === 'target' ? headData.target : undefined;
  const chain: string[] = [];
  const seen = new Set<string>();
  for (;;) {
    let target: string;
    if (nextTarget !== undefined) {
      target = nextTarget;
      nextTarget = undefined;
    } else {
      const trimmed = content.trim();
      if (!trimmed.startsWith('ref:')) return chain;
      if (!/^ref:\s+/.test(trimmed)) return undefined;
      target = trimmed.slice(trimmed.indexOf(':') + 1).trim();
    }
    if (!target.startsWith('refs/') || /^refs\/(bisect|worktree|rewritten)\//.test(target)) return undefined;
    if (seen.has(target) || chain.length >= MAX_HEAD_SYMLINKS) return undefined;
    seen.add(target);
    chain.push(target);
    const ref = checkoutFile(common, target);
    if (!ref) return undefined;
    const refData = readRefFile(ref);
    if (refData.kind === 'missing') return chain;
    if (refData.kind === 'error') return undefined;
    if (refData.kind === 'target') {
      nextTarget = refData.target;
      content = '';
    } else {
      content = refData.content;
    }
  }
}

// Follow a symbolic ref under refs/ in the shared store. Returns the chain
// including the named ref and its targets; empty for a direct or missing ref
// (the literal lock is the only one), undefined when the chain cannot be verified.
function resolveRefChain(name: string, common: string): string[] | undefined {
  if (!name.startsWith('refs/') || /^refs\/(bisect|worktree|rewritten)\//.test(name)) return undefined;
  const path = checkoutFile(common, name);
  if (!path) return undefined;
  const data = readRefFile(path);
  if (data.kind === 'error') return undefined;
  if (data.kind === 'missing') return [];
  let content = data.kind === 'content' ? data.content : '';
  let nextTarget = data.kind === 'target' ? data.target : undefined;
  if (nextTarget === undefined && !content.trim().startsWith('ref:')) return [];
  const chain: string[] = [name];
  const seen = new Set<string>([name]);
  for (;;) {
    let target: string;
    if (nextTarget !== undefined) {
      target = nextTarget;
      nextTarget = undefined;
    } else {
      const trimmed = content.trim();
      if (!trimmed.startsWith('ref:')) return chain;
      if (!/^ref:\s+/.test(trimmed)) return undefined;
      target = trimmed.slice(trimmed.indexOf(':') + 1).trim();
    }
    if (!target.startsWith('refs/') || /^refs\/(bisect|worktree|rewritten)\//.test(target)) return undefined;
    if (seen.has(target) || chain.length > MAX_HEAD_SYMLINKS) return undefined;
    seen.add(target);
    chain.push(target);
    const ref = checkoutFile(common, target);
    if (!ref) return undefined;
    const refData = readRefFile(ref);
    if (refData.kind === 'missing') return chain;
    if (refData.kind === 'error') return undefined;
    if (refData.kind === 'target') {
      nextTarget = refData.target;
      content = '';
    } else {
      content = refData.content;
    }
  }
}

function resolveRevision(pid: number, globalArgs: string[], revision: string, deadline: number): string | undefined {
  const timeout = Math.min(500, Math.floor(deadline - Date.now()));
  if (timeout <= 0) return undefined;
  const context = childGitContext(pid);
  if (!context) return undefined;
  const result = nodeSpawnSync(context.executable, [...replayGlobalArgs(globalArgs), 'rev-parse', '--verify', '--end-of-options', revision], {
    cwd: context.cwd, env: context.env, encoding: 'utf8', timeout, windowsHide: true,
  });
  const oid = result.status === 0 ? result.stdout.trim() : '';
  return /^[0-9a-fA-F]{40,64}$/.test(oid) ? oid.toLowerCase() : undefined;
}

function processStat(pid: number): { state: string; ppid: number; start: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { state: fields[0], ppid: Number(fields[1]), start: fields[19] };
  } catch {
    return undefined;
  }
}

function lockMatches(lock: string, expected: string): boolean {
  try {
    const raw = readFileSync(lock, 'utf8');
    return raw === expected || raw === expected + '\n';
  } catch {
    return false;
  }
}

/** Resolved values, or the time after which a failed lookup may run again. */
export type LookupCache = Map<string, string | { retryAt: number }>;

const LOOKUP_RETRY_MS = 100;

// A lookup can time out on a loaded host, so a failure is never final. Wait at
// least as long as the failed lookup took, so retries cannot fill the scan loop.
function cachedLookup(cache: LookupCache, key: string, lookup: () => string | undefined): string | undefined {
  const cached = cache.get(key);
  if (typeof cached === 'string') return cached;
  const started = Date.now();
  if (cached && started < cached.retryAt) return undefined;
  const resolved = lookup();
  if (cache.size > 1024) cache.clear();
  const finished = Date.now();
  cache.set(key, resolved ?? { retryAt: finished + Math.max(LOOKUP_RETRY_MS, finished - started) });
  return resolved;
}

// A child can override core.hooksPath with -c and bypass the proxy hook.
// Pin its active ref locks once the reservation-marked Git command proves
// ownership by its own arguments and the lock's contents.
export function captureActiveGitLocks(
  scratch: string, leaderRef: string, deadline: number, budget: PinBudget, rootPid?: number,
  resolvedCache: LookupCache = new Map(),
): void {
  if (process.platform !== 'linux') return;
  let common: string;
  try {
    common = commonDir(dirname(scratch));
  } catch {
    return;
  }
  // A hook can leave a writer in the background. It is then no descendant of
  // the root, but it still carries the reservation marker.
  const pids = [...new Set([...(rootPid ? [rootPid] : []), ...trackedWriters(scratch, rootPid).map(writer => writer.pid)]
    .flatMap(procDescendants))];
  const stats = new Map<number, { state: string; ppid: number; start: string }>();
  for (const pid of pids) {
    const stat = processStat(pid);
    if (!stat) continue;
    stats.set(pid, stat);
  }
  const preparedHooks = new Map<number, { pid: number; start: string } | undefined>();
  // A closed lock can prove ownership only while the writer is paused in its
  // reference-transaction prepared callback. A committed/aborted callback or
  // another child can outlive the locks that transaction already released.
  const preparedHook = (pid: number): { pid: number; start: string } | undefined => {
    if (preparedHooks.has(pid)) return preparedHooks.get(pid);
    const found = pids.find(candidate => {
      const proc = stats.get(candidate);
      if (!proc || proc.ppid !== pid || proc.state === 'Z' || proc.state === 'X') return false;
      try {
        const argv = readFileSync(`/proc/${candidate}/cmdline`, 'utf8').split('\0').filter(Boolean);
        return argv.at(-1) === 'prepared' && argv.some(arg => basename(arg) === 'reference-transaction');
      } catch {
        return false;
      }
    });
    const hook = found === undefined ? undefined : { pid: found, start: stats.get(found)!.start };
    preparedHooks.set(pid, hook);
    return hook;
  };
  // The hook can end during this scan, so check the same process again.
  const inPreparedHook = (pid: number): boolean => {
    const hook = preparedHook(pid);
    if (!hook) return false;
    const now = processStat(hook.pid);
    return now !== undefined && now !== null && now.start === hook.start && now.state !== 'Z' && now.state !== 'X';
  };
  let openLocks: Set<string> | undefined;
  const ownsOpen = (identity: LockIdentity): boolean => {
    openLocks ??= openLockIdentities(pids);
    return openLocks.has(`${identity.dev}:${identity.ino}`);
  };
  const ownsLock = (pid: number, lock: string, expected: string, openOnly: boolean): LockIdentity | undefined => {
    const stat = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.ino) return undefined;
    const identity = { dev: stat.dev, ino: stat.ino };
    if (ownsOpen(identity)) return identity;
    if (openOnly || !lockMatches(lock, expected)) return undefined;
    // A foreign writer can hold the same lock content. Claim a closed lock
    // only while this writer's prepared hook holds the transaction.
    return inPreparedHook(pid) ? identity : undefined;
  };
  const pinLock = (pid: number, lock: string, target: string, expected: string, openOnly = false) => {
    if (Date.now() >= deadline) return;
    const identity = ownsLock(pid, lock, expected, openOnly);
    if (!identity) return;
    if (sameFile(lock, target)) return;
    try {
      mkdirSync(dirname(target), { recursive: true });
      if (sameFile(lock, target)) return;
      // A pin from a completed transaction keeps the previous lock inode and
      // would hide a later writer that reacquires the same ref. Ownership of
      // the current lock is proven above, so retire the stale pin first.
      if (existsSync(target)) unlinkSync(target);
      const current = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
      if (!current?.isFile() || current.ino !== identity.ino || current.dev !== identity.dev) return;
      linkSync(lock, target);
      const pinned = lstatSync(target, { bigint: true, throwIfNoEntry: false });
      // The hook must outlive the link: only then was the linked lock still held.
      if (!pinned?.isFile() || pinned.ino !== identity.ino || pinned.dev !== identity.dev ||
          (!ownsOpen(identity) && !inPreparedHook(pid))) {
        unlinkSync(target);
        return;
      }
      budget.pins++;
    } catch { /* Never pin a lock that vanished, changed or cannot be linked. */ }
  };
  const pin = (pid: number, name: string, expected: string, openOnly = false) => {
    if (!name.startsWith('refs/') || /^refs\/(bisect|worktree|rewritten)\//.test(name)) return;
    if (Date.now() >= deadline) return;
    const lock = checkoutFile(common, name + '.lock');
    if (!lock) return;
    pinLock(pid, lock, join(scratch, name === leaderRef ? 'leader-pin' : name + '.lock'), expected, openOnly);
  };
  // A child scanned before it applies -C still has its parent's cwd. Key each
  // lookup by cwd so that early result is not reused after the child moves.
  const lookupKey = (pid: number, invocation: GitInvocation): string | undefined => {
    try {
      return [pid, stats.get(pid)?.start ?? '', readlinkSync(`/proc/${pid}/cwd`), ...invocation.globalArgs].join('\0');
    } catch {
      return undefined;
    }
  };
  const sameRepository = (pid: number, invocation: GitInvocation): boolean => {
    const key = lookupKey(pid, invocation);
    if (!key) return false;
    const cacheKey = `repo:${key}`;
    const resolved = cachedLookup(resolvedCache, cacheKey, () => resolveChildCommonDir(pid, invocation.globalArgs, deadline));
    if (!resolved) return false;
    try {
      return realpathSync(resolved) === realpathSync(common);
    } catch {
      return false;
    }
  };
  const headContexts = new Map<number, { key: string; value: HeadPinContext | undefined }>();
  const childHeadContext = (pid: number, invocation: GitInvocation): HeadPinContext | undefined => {
    const key = lookupKey(pid, invocation);
    if (!key) return undefined;
    const cached = headContexts.get(pid);
    if (cached?.key === key) return cached.value;
    const gitDir = cachedLookup(resolvedCache, `gitdir:${key}`, () => resolveChildGitDir(pid, invocation.globalArgs, deadline));
    const value = gitDir ? childHeadPinContext(gitDir, common, dirname(scratch)) : undefined;
    headContexts.set(pid, { key, value });
    return value;
  };
  const captureHead = (
    pid: number, invocation: GitInvocation, expectedOid: string, noDeref: boolean, openOnly = false,
  ) => {
    if (Date.now() >= deadline) return;
    const context = childHeadContext(pid, invocation);
    if (!context) return;
    const chain = resolveHeadChain(context.writer, common);
    if (!chain) return;
    const headLock = checkoutFile(context.writer, 'HEAD.lock');
    if (!headLock) return;
    // Detached HEAD and --no-deref write the OID; a symbolic HEAD lock stays empty.
    const headTarget = join(scratch, context.pseudoPrefix + 'HEAD-pin');
    if (noDeref || chain.length === 0) {
      pinLock(pid, headLock, headTarget, expectedOid, openOnly);
      return;
    }
    // An empty lock names no owner: a foreign writer's symbolic lock looks the
    // same. Git locks the chain in order, so claim the empty locks by content
    // only when the last lock, which holds the OID, is this writer's.
    const last = chain[chain.length - 1];
    const lastLock = checkoutFile(common, last + '.lock');
    const proven = expectedOid !== '' && lastLock !== undefined && ownsLock(pid, lastLock, expectedOid, openOnly) !== undefined;
    pinLock(pid, headLock, headTarget, '', openOnly || !proven);
    for (const name of chain) {
      if (Date.now() >= deadline) return;
      if (name === last) pin(pid, name, expectedOid, openOnly);
      else pin(pid, name, '', openOnly || !proven);
    }
  };
  const captureRefHead = (pid: number, invocation: GitInvocation, target: string, openOnly: boolean) => {
    if (Date.now() >= deadline) return;
    const context = childHeadContext(pid, invocation);
    if (!context) return;
    const headChain = resolveHeadChain(context.writer, common);
    if (!headChain || headChain.length === 0 || headChain[headChain.length - 1] !== target) return;
    const headLock = checkoutFile(context.writer, 'HEAD.lock');
    if (!headLock) return;
    pinLock(pid, headLock, join(scratch, context.pseudoPrefix + 'HEAD-pin'), '', openOnly);
  };
  const captureRef = (
    pid: number, invocation: GitInvocation, name: string, expectedOid: string, noDeref: boolean, openOnly = false,
  ) => {
    if (Date.now() >= deadline) return;
    if (!name.startsWith('refs/') || /^refs\/(bisect|worktree|rewritten)\//.test(name)) return;
    const chain = noDeref ? [] : resolveRefChain(name, common);
    if (!chain) return;
    if (chain.length === 0) {
      const lock = checkoutFile(common, name + '.lock');
      const proven = expectedOid !== '' && lock !== undefined && ownsLock(pid, lock, expectedOid, openOnly) !== undefined;
      pin(pid, name, expectedOid, openOnly);
      if (proven) captureRefHead(pid, invocation, name, openOnly);
      return;
    }
    // Symbolic ref locks are created along the chain in order. The final lock
    // holds the OID; claim the empty intermediate locks only after proving it.
    const last = chain[chain.length - 1];
    const lastLock = checkoutFile(common, last + '.lock');
    const proven = expectedOid !== '' && lastLock !== undefined && ownsLock(pid, lastLock, expectedOid, openOnly) !== undefined;
    for (const refName of chain) {
      if (Date.now() >= deadline) return;
      if (refName === last) pin(pid, refName, expectedOid, openOnly);
      else pin(pid, refName, '', openOnly || !proven);
    }
    if (proven) captureRefHead(pid, invocation, last, openOnly);
  };
  for (const pid of pids) {
    if (Date.now() >= deadline) return;
    let argv: string[];
    try {
      argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    } catch {
      continue;
    }
    if (argv.at(-1) === '') argv.pop();
    if (argv.length === 0 || !/^git(?:\.exe)?$/.test(basename(argv[0]))) continue;
    const invocation = parseGitInvocation(argv);
    if (!invocation || invocation.command !== 'update-ref') continue;
    if (!invocation.configs.some(value => /^core\.hookspath=/i.test(value))) continue;
    // A child can target another clone with -C or --git-dir while asking for the
    // same ref and OID. Only pin locks in the drain's own repository.
    if (!sameRepository(pid, invocation)) continue;
    const { stdin, nul, deleteMode, noDeref, positional } = parseUpdateRefArgs(invocation.args);
    if (stdin) {
      try {
        const checkDeadline = () => { if (Date.now() >= deadline) throw new DrainTimeout(); };
        const input = readlinkSync(`/proc/${pid}/fd/0`);
        if (input.startsWith('pipe:') || input.startsWith('socket:') || input.includes(' (deleted)')) continue;
        const transactions = parseBatchTransactions(readFileWithBudget(input, checkDeadline), nul ? 'nul' : 'text', checkDeadline);
        const prepared = transactions.length > 1
          ? preparedTransaction(transactions, [pid], pids, name => {
              if (name === 'HEAD') {
                const context = childHeadContext(pid, invocation);
                return context ? checkoutFile(context.writer, 'HEAD.lock') : undefined;
              }
              return checkoutFile(common, name + '.lock');
            }, checkDeadline)
          : transactions[0];
        for (const transaction of transactions) {
          if (Date.now() >= deadline) return;
          for (const [name, expected] of transaction.refs) {
            if (Date.now() >= deadline) return;
            if (name === 'HEAD') {
              captureHead(pid, invocation, expected, noDeref || Boolean(transaction.noDeref), transaction !== prepared);
            } else {
              captureRef(pid, invocation, name, expected, noDeref || Boolean(transaction.noDeref), transaction !== prepared);
            }
          }
        }
      } catch { /* stdin may be unreadable. */ }
      continue;
    }
    const name = positional[0];
    const value = deleteMode ? '' : positional[1];
    if (!name || value === undefined) continue;
    if (name === 'HEAD') {
      let expected: string | undefined;
      if (value === '' || /^0+$/.test(value)) expected = '';
      else if (/^[0-9a-fA-F]{40,64}$/.test(value)) expected = value.toLowerCase();
      else {
        if (Date.now() >= deadline) continue;
        const key = lookupKey(pid, invocation);
        if (!key) continue;
        expected = cachedLookup(resolvedCache, `revision:${key}\0${value}`, () => resolveRevision(pid, invocation.globalArgs, value, deadline));
      }
      if (expected !== undefined) captureHead(pid, invocation, expected, noDeref);
      continue;
    }
    if (value === '' || /^0+$/.test(value)) {
      captureRef(pid, invocation, name, '', noDeref);
    } else if (/^[0-9a-fA-F]{40,64}$/.test(value)) {
      captureRef(pid, invocation, name, value.toLowerCase(), noDeref);
    } else {
      if (Date.now() >= deadline) continue;
      if (!name.startsWith('refs/') || /^refs\/(bisect|worktree|rewritten)\//.test(name)) continue;
      const chain = noDeref ? [] : resolveRefChain(name, common);
      if (!chain) continue;
      const refs = chain.length > 0 ? chain : [name];
      if (!refs.some(ref => {
        const lock = checkoutFile(common, ref + '.lock');
        return lock !== undefined && lstatSync(lock, { throwIfNoEntry: false })?.isFile();
      })) continue;
      const last = refs[refs.length - 1];
      const lastLock = checkoutFile(common, last + '.lock');
      const target = join(scratch, last === leaderRef ? 'leader-pin' : last + '.lock');
      if (lastLock && sameFile(lastLock, target)) continue;
      const key = lookupKey(pid, invocation);
      if (!key) continue;
      const cacheKey = `revision:${key}\0${value}`;
      const resolved = cachedLookup(resolvedCache, cacheKey, () => resolveRevision(pid, invocation.globalArgs, value, deadline));
      if (resolved) captureRef(pid, invocation, name, resolved, noDeref);
    }
  }
}

