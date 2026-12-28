import { installDrainHooks, operationRefs } from './drain-hook-proxy.js';
import { exited, registerWriter, reservationExited } from './drain-process.js';
import { addDirectoryRenameCandidates, addSubtreeCandidates } from './drain-subtree.js';
import { releaseNestedIndex } from './drain-nested-index.js';
import {
  captureActiveGitLocks, captureOpenLocks, type LookupCache, pidScanRange, RESERVATION_ENV, signalTrackedWriters, trackedWriters,
} from './drain-platform.js';
export { pidScanRange };
import { currentStrictProcessStartIdentity } from './team-owner-epoch.js';
import {
  batchWriterAlive, captureBatchIntents, captureBatches, captureOwnedLocks, checkoutFile, commonDir,
  countPins, DrainTimeout, hasBatchIntents, hasPendingBatches, ownedBatchRefs, promoteOwnedBatches,
  releaseRefPins, remaining, resumeBatchWriters, sameFile, stoppedBatchWriters,
} from './drain-batch.js';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { shellQuote } from './tmux-session.js';
import { startWindowsDrainGit } from './windows-drain-git.js';
import { killProcessTree } from '../platform/process-utils.js';

export { DrainTimeout };
export type DrainGit = (cwd: string, ...args: string[]) => Promise<string>;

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
  const leaderJournal = join(scratch, 'leader-checkout.json');
  if (existsSync(leaderJournal) &&
      !recoverLeaderCheckout(leaderJournal, activeMerger ? 100 : 5000, deadline)) {
    throw new Error('Cannot verify interrupted leader checkout');
  }
  renameSync(join(scratch, 'index'), join(dir, 'index'));
}

function reservedLeaderRef(scratch: string): string | undefined {
  try {
    const ref = readFileSync(join(scratch, 'leader-ref'), 'utf8').trim();
    if (!ref.startsWith('refs/') || ref.split('/').some(part => !part || part === '.' || part === '..')) return;
    return ref;
  } catch {
    return undefined;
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
    // Reservation-marked writers, including detached setsid children, can
    // outlive both the runtime and its original process group.
    if (trackedWriters(scratch).length > 0) return;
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
      const budget = { pins: 0, exhausted: false };
      const reservedLeader = reservedLeaderRef(scratch) ?? leaderRef;
      promoteOwnedBatches(scratch);
      captureBatches(scratch, reservedLeader, deadline, budget, true);
      captureBatchIntents(scratch, reservedLeader, deadline, budget, true);
      if (budget.exhausted || hasPendingBatches(scratch) || hasBatchIntents(scratch)) throw new DrainTimeout();
      if (Date.now() >= deadline && (budget.pins > 4096 || countPins(scratch) > 4096)) throw new DrainTimeout();
      if (existsSync(join(scratch, 'index'))) recoverDrainIndex(scratch, dir, undefined, deadline);
      const common = commonDir(dir);
      releaseReservation(scratch, checkoutFile(common, reservedLeader + '.lock'), deadline);
    } catch (error) {
      renameSync(claim, child); // Allow a retry in this same runtime.
      throw error;
    }
  } catch (error) {
    if (error instanceof DrainTimeout) throw error;
    // An unrecognized lock or an unverifiable owner is never ours to remove.
  }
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

function checkoutQueryEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  return { ...env, ...overrides };
}

function leaderTrackedPaths(worktree: string, base: string, candidates: string[], timeout: number, deadline: number): Set<string> | undefined {
  const query = Buffer.byteLength(candidates.join('\0')) + candidates.length * 3 < 24_000
    ? ['--literal-pathspecs', 'ls-files', '-z', '--', ...candidates]
    : ['diff-index', '--cached', '--no-renames', '--name-only', '--diff-filter=A', '-z', base, '--'];
  const files = spawnSync('git', ['-c', 'core.fsmonitor=false', ...query], {
    cwd: worktree, env: checkoutQueryEnv(), encoding: 'utf8', windowsHide: true,
    timeout: Math.min(timeout, remaining(deadline)), killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
  });
  if (queryTimedOut(files)) throw new DrainTimeout();
  if (files.error || files.status !== 0) return undefined;
  return new Set(files.stdout.split('\0'));
}

interface LeaderTreeEntry {
  mode: string;
  type: string;
  oid: string;
}

function leaderTreeEntries(worktree: string, commit: string, candidates: string[], timeout: number, deadline: number): Map<string, LeaderTreeEntry> | undefined {
  const entries = new Map<string, LeaderTreeEntry>();
  for (const names of nameChunks(candidates)) {
    const result = spawnSync('git', ['--literal-pathspecs', 'ls-tree', '-r', '-z', commit, '--', ...names], {
      cwd: worktree, env: checkoutQueryEnv(), encoding: 'utf8', windowsHide: true,
      timeout: Math.min(timeout, remaining(deadline)), killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
    });
    if (queryTimedOut(result)) throw new DrainTimeout();
    if (result.error || result.status !== 0) return undefined;
    for (const entry of result.stdout.split('\0')) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      if (tab === -1) continue;
      const meta = entry.slice(0, tab).split(' ');
      if (meta.length < 3) continue;
      entries.set(entry.slice(tab + 1), { mode: meta[0], type: meta[1], oid: meta[2].toLowerCase() });
    }
  }
  return entries;
}

function leaderHead(worktree: string, timeout: number, deadline: number): string | undefined {
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', 'rev-parse', '--verify', 'HEAD'], {
    cwd: worktree, env: checkoutQueryEnv(), encoding: 'utf8', windowsHide: true,
    timeout: Math.min(timeout, remaining(deadline)), killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
  });
  if (queryTimedOut(result)) throw new DrainTimeout();
  if (result.error || result.status !== 0) return undefined;
  return result.stdout.trim().toLowerCase();
}

function leaderTrackedCandidates(worktree: string, base: string, commit: string, timeout: number, deadline: number): string[] {
  const query = (args: string[]) => spawnSync('git', args, {
    cwd: worktree, env: checkoutQueryEnv(), encoding: 'utf8', windowsHide: true,
    timeout: Math.min(timeout, remaining(deadline)), killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
  });
  const head = query(['-c', 'core.fsmonitor=false', 'rev-parse', '--verify', 'HEAD']);
  if (head.error || head.status !== 0 || head.stdout.trim().toLowerCase() !== base.toLowerCase()) return [];
  const diff = query([
    '--literal-pathspecs', '-c', 'core.fsmonitor=false', 'diff', '--no-ext-diff', '--no-renames',
    '--name-only', '--diff-filter=MDT', '-z', base, commit, '--',
  ]);
  if (diff.error || diff.status !== 0) return [];
  const changed = diff.stdout.split('\0').filter(Boolean);
  const clean: string[] = [];
  let chunk: string[] = [];
  let bytes = 0;
  const flush = () => {
    if (chunk.length === 0) return;
    const dirty = query([
      '--literal-pathspecs', '-c', 'core.fsmonitor=false', 'diff-index', '--name-only', '-z', base, '--', ...chunk,
    ]);
    if (!dirty.error && dirty.status === 0) {
      const dirtyNames = new Set(dirty.stdout.split('\0').filter(Boolean));
      for (const name of chunk) if (!dirtyNames.has(name)) clean.push(name);
    }
    chunk = [];
    bytes = 0;
  };
  for (const name of changed) {
    const size = Buffer.byteLength(name) + 1;
    if (chunk.length > 0 && bytes + size > 20_000) flush();
    chunk.push(name);
    bytes += size;
  }
  flush();
  return clean;
}

function checkoutQueryBuffer(worktree: string, args: string[], env: NodeJS.ProcessEnv, timeout: number, deadline: number): Buffer | undefined {
  const budget = Math.floor(Math.min(timeout, deadline - Date.now()));
  if (budget <= 0) throw new DrainTimeout();
  const result = spawnSync('git', args, {
    cwd: worktree, env: checkoutQueryEnv(env), windowsHide: true,
    timeout: budget, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (queryTimedOut(result)) throw new DrainTimeout();
  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) return undefined;
  return result.stdout;
}

function checkoutRepresentation(worktree: string, source: string, name: string, oid: string, timeout: number, deadline: number): Buffer | undefined {
  return checkoutQueryBuffer(worktree, [
    '-c', 'core.fsmonitor=false', 'cat-file', '--filters', '--path', name, oid,
  ], { GIT_ATTR_SOURCE: source }, timeout, deadline);
}

function rawBlob(worktree: string, oid: string, timeout: number, deadline: number): Buffer | undefined {
  return checkoutQueryBuffer(worktree, ['cat-file', 'blob', oid], {}, timeout, deadline);
}

type LeaderPathState =
  | { kind: 'absent' }
  | { kind: 'symlink'; target: Buffer }
  | { kind: 'file'; content: Buffer; exec: boolean }
  | { kind: 'other' };

function readLeaderPathState(path: string): LeaderPathState | undefined {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : undefined;
  }
  try {
    if (stat.isSymbolicLink()) return { kind: 'symlink', target: Buffer.from(readlinkSync(path), 'utf8') };
    if (stat.isFile()) return { kind: 'file', content: readFileSync(path), exec: (stat.mode & 0o100) !== 0 };
  } catch {
    return undefined;
  }
  return { kind: 'other' };
}

function matchesLeaderEntry(worktree: string, source: string, name: string, entry: LeaderTreeEntry | undefined, state: LeaderPathState, timeout: number, deadline: number): boolean | undefined {
  if (!entry) return state.kind === 'absent';
  if (entry.type !== 'blob') return false;
  if (entry.mode === '120000') {
    if (state.kind !== 'symlink') return false;
    return gitBlobOid(state.target, entry.oid.length) === entry.oid;
  }
  if (entry.mode !== '100644' && entry.mode !== '100755') return false;
  if (state.kind !== 'file') return false;
  if (process.platform !== 'win32' && state.exec !== (entry.mode === '100755')) return false;
  const expected = checkoutRepresentation(worktree, source, name, entry.oid, timeout, deadline);
  if (!expected) return undefined;
  return expected.equals(state.content);
}

function sameLeaderPathState(left: LeaderPathState | undefined, right: LeaderPathState): boolean {
  if (!left || left.kind !== right.kind) return false;
  if (left.kind === 'symlink' && right.kind === 'symlink') return left.target.equals(right.target);
  if (left.kind === 'file' && right.kind === 'file') return left.exec === right.exec && left.content.equals(right.content);
  return left.kind === 'absent';
}

function restoreLeaderBase(worktree: string, name: string, baseEntry: LeaderTreeEntry | undefined, baseCommit: string, matched: LeaderPathState, timeout: number, deadline: number): boolean {
  const path = checkoutFile(worktree, name);
  if (!path || !baseEntry || baseEntry.type !== 'blob') return false;
  let temp: string | undefined;
  try {
    let prepared: { kind: 'symlink'; target: Buffer } | { kind: 'file'; content: Buffer };
    if (baseEntry.mode === '120000') {
      const target = rawBlob(worktree, baseEntry.oid, timeout, deadline);
      if (!target) return false;
      prepared = { kind: 'symlink', target };
    } else if (baseEntry.mode === '100644' || baseEntry.mode === '100755') {
      const content = checkoutRepresentation(worktree, baseCommit, name, baseEntry.oid, timeout, deadline);
      if (!content) return false;
      prepared = { kind: 'file', content };
    } else {
      return false;
    }
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    temp = join(dir, `.omc-restore-${randomUUID()}`);
    if (prepared.kind === 'symlink') symlinkSync(prepared.target.toString('utf8'), temp);
    else writeFileSync(temp, prepared.content);
    const current = readLeaderPathState(path);
    if (!current || !sameLeaderPathState(current, matched)) return false;
    if (prepared.kind === 'file' && process.platform !== 'win32') {
      const mode = current.kind === 'file' ? lstatSync(path).mode & 0o777 : lstatSync(temp).mode & 0o777;
      chmodSync(temp, baseEntry.mode === '100755' ? (mode | 0o111) : (mode & ~0o111));
    }
    if (current.kind !== 'absent') setAsideCheckout(worktree, [name], deadline);
    renameSync(temp, path);
    temp = undefined;
    return true;
  } catch (err) {
    if (err instanceof DrainTimeout) throw err;
    return false;
  } finally {
    if (temp) {
      try { rmSync(temp, { force: true }); } catch { /* The temporary file is outside the restored path. */ }
    }
  }
}

function gitBlobOid(content: Buffer, oidLength: number): string {
  return createHash(oidLength === 64 ? 'sha256' : 'sha1')
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest('hex');
}

// A query killed at its limit means the drain budget ran out. A query that
// fails for any other reason is evidence about the content it read.
function queryTimedOut(result: { error?: Error }): boolean {
  return (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
}

// Split names into argv-sized chunks so long journals stay below platform limits.
function nameChunks(names: string[]): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let bytes = 0;
  for (const name of names) {
    const size = Buffer.byteLength(name) + 1;
    if (chunk.length > 0 && bytes + size > 20_000) {
      chunks.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(name);
    bytes += size;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

// Git writes files, then the index, then HEAD. When a ref transaction stops after
// the index write, HEAD is still base while the index already holds the merge
// commit. Index entries are compared with base first: a stale index.lock from the
// killed merge must not block recovery that needs no index write.
// Git's refusal when the leader changed an index entry or a worktree file. Messages are read under LC_ALL=C.
const LEADER_CHANGE_REFUSAL = /not uptodate|would be overwritten|unmerged|resolve your current index/i;

// Journaled paths whose index entry differs from base. Undefined when a query fails.
function leaderWrittenPaths(worktree: string, base: string, names: string[], timeout: number, deadline: number): string[] | undefined {
  const written: string[] = [];
  for (const chunk of nameChunks(names)) {
    const result = spawnSync('git', ['--literal-pathspecs', '-c', 'core.fsmonitor=false', 'diff-index', '--cached', '--no-renames', '--name-only', '-z', base, '--', ...chunk], {
      cwd: worktree, env: checkoutQueryEnv(), encoding: 'utf8', windowsHide: true,
      timeout: Math.min(timeout, remaining(deadline)), killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
    });
    if (queryTimedOut(result)) throw new DrainTimeout();
    if (result.error || result.status !== 0) return undefined;
    written.push(...result.stdout.split('\0').filter(Boolean));
  }
  return written;
}

// Runs only when the index already holds the merge commit. One read-tree moves the
// index and the journaled files back to base together. A refusal caused by leader
// edits changes nothing and reports the paths as unverified. Any other failure
// (index.lock, killed process) returns false so the journal and reservation
// wait for the next start. The read-tree has no timeout: the merge already wrote
// these same files within its own budget, and an interrupted write would leave
// them half-restored.
function restoreWrittenLeaderIndex(worktree: string, base: string, commit: string, names: string[], uncertain: string[]): boolean {
  const result = spawnSync('git', ['read-tree', '-m', '-u', commit, base], {
    cwd: worktree, env: checkoutQueryEnv({ LC_ALL: 'C' }), encoding: 'utf8', windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if (!result.error && result.status === 0) return true;
  if (!result.error && result.status !== null && LEADER_CHANGE_REFUSAL.test(result.stderr)) {
    uncertain.push(...names);
    return true;
  }
  const reason = result.error?.message ?? (result.signal ? `killed by ${result.signal}` : result.stderr.trim().split('\n')[0]);
  console.warn(`[team/merge-orchestrator] Cannot restore interrupted leader checkout in ${worktree}: ${reason}`);
  return false;
}

function warnUnverified(uncertain: string[]): void {
  const shown = uncertain.slice(0, 20).join(', ');
  console.warn(`[team/merge-orchestrator] Interrupted leader checkout left unverified paths in place: ${shown}${uncertain.length > 20 ? ` (+${uncertain.length - 20} more)` : ''}`);
}

// At startup no drain deadline can run out, so only one file's query timing out is
// a budget event. That file stays unverified and recovery continues.
function startupFileTimedOut(err: unknown, deadline: number): boolean {
  return err instanceof DrainTimeout && deadline === Infinity;
}

// True when a tracked path ends at base content. False leaves it in place as unverified.
function settleTrackedLeaderPath(worktree: string, base: string, commit: string, name: string, baseEntry: LeaderTreeEntry | undefined, targetEntry: LeaderTreeEntry | undefined, timeout: number, deadline: number): boolean {
  if ((baseEntry && baseEntry.type !== 'blob') || (targetEntry && targetEntry.type !== 'blob')) return false;
  const path = checkoutFile(worktree, name);
  if (!path) return false;
  const state = readLeaderPathState(path);
  if (!state || state.kind === 'other') return false;
  if (matchesLeaderEntry(worktree, base, name, baseEntry, state, timeout, deadline) === true) return true;
  return matchesLeaderEntry(worktree, commit, name, targetEntry, state, timeout, deadline) === true &&
    restoreLeaderBase(worktree, name, baseEntry, base, state, timeout, deadline);
}

// Recover an interrupted fast-forward checkout in the leader worktree. Added
// files are moved aside and modified, deleted, type or mode-changed tracked
// paths are restored to base when they match the interrupted checkout state.
// Anything ambiguous is left in place and reported. Returns false when the
// budget runs out, so the caller keeps the journal and reservation for the next start.
function recoverLeaderCheckout(journal: string, timeout: number, deadline: number): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(journal, 'utf8'));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const { worktree, base, commit, candidates, tracked } = parsed as Record<string, unknown>;
  if (typeof worktree !== 'string' || !worktree || typeof base !== 'string' || !/^[0-9a-f]{40,64}$/i.test(base) ||
      typeof commit !== 'string' || !/^[0-9a-f]{40,64}$/i.test(commit) ||
      !Array.isArray(candidates) || candidates.some(name => typeof name !== 'string' || !name) ||
      (tracked !== undefined && (!Array.isArray(tracked) || tracked.some(name => typeof name !== 'string' || !name)))) return false;
  if (!lstatSync(worktree, { throwIfNoEntry: false })?.isDirectory()) return true;
  try {
    return restoreLeaderCheckout(worktree, base, commit, candidates as string[], (tracked ?? []) as string[], timeout, deadline);
  } catch (err) {
    // An exhausted budget keeps the journal for the next start. Mismatched content is reported as uncertain.
    if (err instanceof DrainTimeout) return false;
    throw err;
  }
}

// Restore journaled paths to base where they still match the interrupted state,
// and report every path that cannot be proven. Throws DrainTimeout when the drain
// budget runs out; at startup a single slow file is reported as uncertain instead.
function restoreLeaderCheckout(worktree: string, base: string, commit: string, names: string[], trackedNames: string[], timeout: number, deadline: number): boolean {
  if (names.length === 0 && trackedNames.length === 0) return true;
  const head = leaderHead(worktree, timeout, deadline);
  if (head === undefined) return false;
  const atBase = head === base.toLowerCase();
  const journaled = [...names, ...trackedNames];
  if (atBase) {
    const written = leaderWrittenPaths(worktree, base, journaled, timeout, deadline);
    if (written === undefined) return false;
    if (written.length > 0) {
      // The index already holds the merge commit, so the files are at the commit too.
      const refused: string[] = [];
      if (!restoreWrittenLeaderIndex(worktree, base, commit, journaled, refused)) return false;
      if (refused.length > 0) warnUnverified(refused);
      return true;
    }
  }
  const indexTracked = leaderTrackedPaths(worktree, base, names, timeout, deadline);
  if (!indexTracked) return false;
  const untracked = names.filter(name => !indexTracked.has(name));
  const canRestoreTracked = atBase && trackedNames.length > 0;
  const baseEntries = canRestoreTracked
    ? leaderTreeEntries(worktree, base, trackedNames, timeout, deadline) : new Map<string, LeaderTreeEntry>();
  if (!baseEntries) return false;
  const targetNames = [...untracked, ...(canRestoreTracked ? trackedNames : [])];
  const commitEntries = targetNames.length > 0
    ? leaderTreeEntries(worktree, commit, targetNames, timeout, deadline) : new Map<string, LeaderTreeEntry>();
  if (!commitEntries) return false;
  const proven: string[] = [];
  const uncertain: string[] = [];
  for (const name of untracked) {
    remaining(deadline);
    try {
      const entry = commitEntries.get(name);
      if (!entry || entry.type !== 'blob') continue;
      const path = checkoutFile(worktree, name);
      if (!path) continue;
      const state = readLeaderPathState(path);
      if (!state || (state.kind !== 'file' && state.kind !== 'symlink')) continue;
      const matched = matchesLeaderEntry(worktree, commit, name, entry, state, timeout, deadline);
      if (matched === true) proven.push(name);
      else uncertain.push(name);
    } catch (err) {
      if (!startupFileTimedOut(err, deadline)) throw err;
      uncertain.push(name);
    }
  }
  if (canRestoreTracked) {
    for (const name of trackedNames) {
      remaining(deadline);
      let settled: boolean;
      try {
        settled = settleTrackedLeaderPath(worktree, base, commit, name, baseEntries.get(name), commitEntries.get(name), timeout, deadline);
      } catch (err) {
        if (!startupFileTimedOut(err, deadline)) throw err;
        settled = false;
      }
      if (!settled) uncertain.push(name);
    }
  } else if (trackedNames.length > 0 && head !== commit.toLowerCase()) {
    uncertain.push(...trackedNames);
  }
  try {
    setAsideCheckout(worktree, proven, deadline);
  } finally {
    if (uncertain.length > 0) warnUnverified(uncertain);
  }
  return true;
}

/** Drain serializes Git commands. One timer covers both the mutex wait and every child. */
export function createDrainGit(deadline: number, mergerPath: string, leaderRef: string) {
  const automaticTrace2 = /^(?:0|false|off|no|)$/i.test(process.env.GIT_TRACE2 ?? '');
  // Use a real file instead of /dev/null: MSYS shell path conversion turns
  // /dev/null into the reserved device name 'nul', which Git warns about.
  // Keep the log inside an owner-only directory so automatically enabled
  // tracing cannot expose argv credentials to other local users.
  const trace2Dir = join(tmpdir(), `omc-drain-trace2-${process.pid}-${randomUUID()}`);
  try {
    mkdirSync(trace2Dir, { mode: 0o700 });
  } catch {
    // Git skips tracing when the directory is missing, so a full disk cannot stop the drain.
  }
  const trace2Target = join(trace2Dir, 'trace2.log');
  // Git appends to this file. Reset it before every child so a long drain
  // never accumulates trace output across commands.
  const resetTrace2Target = () => {
    try {
      rmSync(trace2Target, { force: true });
      // Precreate owner-only so Git preserves the mode when appending.
      writeFileSync(trace2Target, '', { mode: 0o600, flag: 'wx' });
    } catch {
      // Trace output is diagnostic only; never block drain progress on it.
    }
  };
  const cleanupTrace2Target = () => {
    try {
      rmSync(trace2Dir, { recursive: true, force: true });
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
  let gitVersionLoaded = false;
  let gitVersion: string | undefined;
  let terminationDeadline = Infinity;
  const cleanup = { pins: 0, exhausted: false };
  const resolvedCache: LookupCache = new Map();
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
      let awaitingProof: number[] = [];
      if (scratch) {
        const reservation = scratch;
        try {
          const stopped = stoppedBatchWriters(reservation);
          // A batch stopped before prepared has no proof yet. Resume only that
          // case to its proxy hook so it can record lock ownership instead of
          // committing after the drain deadline. Prepared handoffs already have
          // a pending marker and must finish under the normal cleanup path.
          const prepared = readdirSync(reservation).some(name => {
            if (/^transaction-\d+\.(?:pending|pinned|owned)$/.test(name)) return true;
            if (!/^transaction-\d+\.prepared$/.test(name)) return false;
            try {
              return stopped.includes(Number(readFileSync(join(reservation, name), 'utf8')));
            } catch {
              return false;
            }
          });
          if (stopped.length > 0 && !prepared) {
            awaitingProof = stopped;
            writeFileSync(join(reservation, 'hold'), '');
          }
          captureOpenLocks(reservation, pid);
          captureActiveGitLocks(reservation, leaderRef, Math.max(deadline, Date.now() + 250), cleanup, pid, resolvedCache);
        } catch { /* Best-effort capture must never block termination. */ }
      }
      // Let Git remove its index lock. Hooks can close their pipes and ignore TERM,
      // so finish the group even when Git exits before the escalation timer.
      const force = () => {
        // TERM handlers can start new writers during the grace period.
        try {
          if (scratch) {
            const settleDeadline = Math.max(deadline, Date.now() + 250);
            captureBatches(scratch, leaderRef, settleDeadline, cleanup, true);
            captureBatchIntents(scratch, leaderRef, settleDeadline, cleanup, false);
            captureOpenLocks(scratch, pid);
            captureActiveGitLocks(scratch, leaderRef, settleDeadline, cleanup, pid, resolvedCache);
          }
        } catch { /* Best-effort capture must never block termination. */ }
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // The detached group may already be gone. Never signal a recycled PID.
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        if (scratch) {
          try { signalTrackedWriters(scratch, 'SIGKILL', pid); } catch { /* Best-effort termination. */ }
        }
      };
      let escalation: ReturnType<typeof setTimeout> | undefined;
      const terminate = () => {
        if (child.exitCode === null && child.signalCode === null) void killProcessTree(pid, 'SIGTERM');
        else force();
        if (scratch) signalTrackedWriters(scratch, 'SIGTERM', pid);
        // An overdue finish retry can run before an overdue escalation. Only
        // start the reap window once SIGKILL has actually been dispatched.
        escalation = setTimeout(() => {
          force();
          terminationDeadline = Date.now() + 50;
        }, 50);
      };
      child.stdout.destroy();
      child.stderr.destroy();
      finishTimeout = () => {
        if (escalation) clearTimeout(escalation);
        resolve('drain-timeout');
      };
      if (scratch && awaitingProof.length > 0) {
        const reservation = scratch;
        try { resumeBatchWriters(awaitingProof); } catch { /* Best effort. */ }
        // Let a stopped batch reach prepared so the hook publishes ownership
        // proof. Then freeze it so termination leaves the locks for dispose.
        const proofDeadline = Date.now() + 5000;
        const poll = () => {
          let proved = false;
          try {
            proved = readdirSync(reservation).some(name => /^transaction-\d+\.(?:owned|pending|pinned)$/.test(name));
          } catch { /* Reservation removed. */ }
          if (proved) {
            try { captureOwnedLocks(reservation, leaderRef); } catch { /* Keep recovery best effort. */ }
            for (const stoppedPid of awaitingProof) {
              try { process.kill(stoppedPid, 'SIGSTOP'); } catch { /* Exited after proof. */ }
            }
            terminate();
            return;
          }
          if (batchWriterAlive(awaitingProof) && Date.now() < proofDeadline) {
            const skipped = setTimeout(poll, 5);
            skipped.unref();
            return;
          }
          terminate();
        };
        poll();
      } else {
        terminate();
      }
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
        writeFileSync(join(temp, 'leader-ref'), leaderRef);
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
    // Moving the leader branch writes its ref from the leader worktree or the
    // repository root, so that invocation needs the same hook proxy as a merge.
    const leaderRefWrite = (args[0] === 'merge' && args[1] === '--ff-only')
      || (args[0] === 'update-ref' && args.includes(leaderRef));
    const proxied = (cwd === mergerPath && ['reset', 'read-tree', 'checkout', 'merge', 'merge-tree', 'fetch', 'diff-files', 'diff'].includes(args[0]))
      || leaderRefWrite;
    if (!scratch || !leaderLock || (!audit && !proxied)) {
      return run(cwd, args);
    }

    // Index hooks, preview drivers and diagnostic diff clean filters can launch ref writers. A prior command can change the hook directory
    // or install new hooks in place, so the proxy belongs to one Git invocation.
    const hooks = resolve(cwd, await run(cwd, ['rev-parse', '--git-path', 'hooks/']));
    if (!gitVersionLoaded) {
      try {
        gitVersion = await run(mergerPath, ['--version']);
      } catch (err) {
        if (err instanceof DrainTimeout || expired) throw err;
        gitVersion = undefined;
      }
      gitVersionLoaded = true;
    }
    const proxy = installDrainHooks(commonDir(dirname(scratch)), hooks, scratch, leaderRef, leaderLock, trace2Target, gitVersion);
    const indexDir = scratch;
    const invoke = async () => {
      const batches = setInterval(() => {
        // TERM handlers and closing hooks can publish late batches during the grace period.
        const settleDeadline = expired ? Math.max(deadline, Date.now() + 250) : deadline;
        try {
          captureBatches(indexDir, leaderRef, settleDeadline, cleanup, expired);
          captureActiveGitLocks(indexDir, leaderRef, settleDeadline, cleanup, active?.pid, resolvedCache);
        } catch { /* Best-effort scan for a child that bypassed the proxy hooks. */ }
      }, 10);
      try {
        return await run(cwd, args, undefined, proxy);
      } finally {
        clearInterval(batches);
      }
    };
    const replaceableAdditions = (root: string) => additions.filter(name => {
      if (Date.now() >= deadline) throw new DrainTimeout();
      const path = checkoutFile(root, name);
      if (!path) return false;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      // Git can replace a tree containing directories only, but not user files.
      return !stat || (stat.isDirectory() && emptyDirectoryTree(path));
    });
    const journaled = async (name: string, payload: unknown) => {
      const journal = join(indexDir, name);
      writeFileSync(journal + '.tmp', JSON.stringify(payload));
      renameSync(journal + '.tmp', journal);
      try {
        return await invoke();
      } finally {
        if (!expired) unlinkSync(journal);
      }
    };
    if (args[0] === 'merge' && args[1] === '--no-ff') {
      const replaceable = replaceableAdditions(cwd);
      if (replaceable.length) return journaled('checkout.json', { base: checkoutBase, candidates: replaceable });
    }
    if (args[0] === 'merge' && args[1] === '--ff-only' && cwd !== mergerPath &&
        /^[0-9a-f]{40,64}$/i.test(checkoutBase)) {
      const commit = args.at(-1);
      if (commit && /^[0-9a-f]{40,64}$/i.test(commit)) {
        const replaceable = replaceableAdditions(cwd);
        const tracked = leaderTrackedCandidates(cwd, checkoutBase, commit.toLowerCase(), 5000, deadline);
        if (replaceable.length || tracked.length) {
          return journaled('leader-checkout.json', {
            worktree: cwd,
            base: checkoutBase,
            commit: commit.toLowerCase(),
            candidates: replaceable,
            tracked,
          });
        }
      }
    }
    return invoke();
  };

  async function dispose(): Promise<void> {
    clearTimeout(timer);
    if (windows) await windows.stop();
    cleanupTrace2Target();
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
      // A prepared batch may have recorded ownership before the timeout. Large
      // settlements defer to restart recovery instead of spending the shutdown
      // budget pinning thousands of locks. Small ones settle now.
      const owned = ownedBatchRefs(scratch);
      if (owned > 4096 && Date.now() >= deadline) {
        linkSync(join(scratch, 'owner'), join(scratch, 'deferred'));
        return;
      }
      if (owned > 0) promoteOwnedBatches(scratch);
      // Settle residual handoffs with a bounded cleanup budget. Keep their
      // metadata when the budget expires so restart recovery can resume.
      const hadPending = hasPendingBatches(scratch);
      const hadIntents = hasBatchIntents(scratch);
      const hadBatchWork = hadPending || hadIntents;
      if (hadBatchWork) {
        const settleDeadline = Date.now() + 250;
        if (hadPending) captureBatches(scratch, leaderRef, settleDeadline, cleanup, true);
        if (hadIntents) captureBatchIntents(scratch, leaderRef, settleDeadline, cleanup, true);
      }
      if (cleanup.exhausted || hasPendingBatches(scratch) || hasBatchIntents(scratch)) {
        linkSync(join(scratch, 'owner'), join(scratch, 'deferred'));
        return;
      }
      // Large batches can take longer to unlink than the entire reap window.
      // Leave ownership intact for restart rather than walking the pin tree
      // after the shutdown deadline. Small batches still release immediately.
      if (Date.now() >= deadline && (cleanup.pins > 4096 || countPins(scratch) > 4096)) {
        linkSync(join(scratch, 'owner'), join(scratch, 'deferred'));
        return;
      }
      // Bound the whole journal walk, not just the Git index probe.
      recoverDrainIndex(scratch, dir, mergerPath, Date.now() + 200);
      // Closing a Windows Job also kills redirected writers after Git exits normally.
      releaseReservation(scratch, expired || windows || cleanup.exhausted || hadBatchWork ? leaderLock : undefined);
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
