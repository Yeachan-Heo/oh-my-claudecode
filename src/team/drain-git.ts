import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { shellQuote } from './tmux-session.js';
import { startWindowsDrainGit } from './windows-drain-git.js';
import { killProcessTree } from '../platform/process-utils.js';

export class DrainTimeout extends Error {}
export type DrainGit = (cwd: string, ...args: string[]) => Promise<string>;

// Git stores split-index entries in immutable, content-addressed files beside
// the index. Link them before the index can be read in either Git directory.
function linkSharedIndexes(from: string, to: string): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (!entry.isFile() || !/^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.name)) continue;
    const target = join(to, entry.name);
    if (!existsSync(target)) linkSync(join(from, entry.name), target);
  }
}

function installDrainIndex(scratch: string, dir: string): void {
  linkSharedIndexes(scratch, dir);
  renameSync(join(scratch, 'index'), join(dir, 'index'));
}

// During 'prepared' Git holds the listed refs. Keep a hard link to the
// leader lock so we can distinguish it from a later writer's file even if
// Git dies in the hook. Forward the original arguments, stdin and exit code.
function installDrainHooks(hooks: string, scratch: string, ref: string, lock: string): string {
  const executable = (file: string) => {
    const stat = statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && (process.platform === 'win32' || (stat.mode & 0o111) !== 0);
  };
  if (!executable(join(hooks, 'reference-transaction'))) return hooks;
  const proxy = join(scratch, 'hooks');
  mkdirSync(proxy);
  const pathArg = (path: string) => shellQuote(path.split(sep).join('/'));
  const capture = `if [ "$1" = prepared ] && [ "$GIT_DIR" -ef ${pathArg(scratch)} ]; then
  input="$GIT_DIR/transaction-$$"
  cat > "$input" || exit 1
  while read -r old new name; do
    if [ "$name" = ${shellQuote(ref)} ] && [ -f ${pathArg(lock)} ]; then
      ln -f ${pathArg(lock)} "$GIT_DIR/leader-pin" || exit 1
    fi
  done < "$input"
  exec < "$input"
fi
`;
  for (const name of readdirSync(hooks)) {
    if (!/^[a-z-]+$/.test(name)) continue;
    const original = join(hooks, name);
    if (!executable(original)) continue;
    const preamble = name === 'reference-transaction' ? capture : '';
    writeFileSync(join(proxy, name), `#!/bin/sh\n${preamble}exec ${pathArg(original)} "$@"\n`, { mode: 0o700 });
  }
  return proxy;
}

function sameFile(a: string, b: string): boolean {
  const left = lstatSync(a, { bigint: true, throwIfNoEntry: false });
  const right = lstatSync(b, { bigint: true, throwIfNoEntry: false });
  return !!left?.isFile() && !!right?.isFile() && left.ino !== 0n && left.ino === right.ino && left.dev === right.dev;
}

function exited(pid: number, group = false): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(group ? -pid : pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

// The exclusive link to our owner record reserves Git's index.lock name.
function releaseReservation(scratch: string, leaderLock?: string): void {
  const owner = join(scratch, 'owner');
  const lock = join(dirname(scratch), 'index.lock');
  if (sameFile(owner, lock)) {
    if (leaderLock && sameFile(join(scratch, 'leader-pin'), leaderLock)) unlinkSync(leaderLock);
    unlinkSync(lock);
  }
  rmSync(scratch, { recursive: true, force: true });
}

function commonDir(dir: string): string {
  return resolve(dir, readFileSync(join(dir, 'commondir'), 'utf8').trim());
}

export function recoverDrainReservation(dir: string, leaderRef: string): void {
  const lock = join(dir, 'index.lock');
  const stat = lstatSync(lock, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink < 2 || stat.size > 1024) return;
  try {
    const { host, pid, name } = JSON.parse(readFileSync(lock, 'utf8'));
    if (host !== hostname() || !/^omc-drain-[a-zA-Z0-9]{6}$/.test(name) || !exited(pid)) return;
    const scratch = join(dir, name);
    if (!lstatSync(scratch).isDirectory() || !sameFile(join(scratch, 'owner'), lock)) return;
    // A detached POSIX group or the Windows Job host can outlive the runtime.
    const child = join(scratch, 'git-pid');
    if (!exited(Number(readFileSync(child, 'utf8')), process.platform !== 'win32')) return;
    // A vetoed merge can leave additions tracked only by the private index.
    // Publish it before claiming cleanup so a failed rename can be retried.
    if (existsSync(join(scratch, 'index'))) installDrainIndex(scratch, dir);
    // Only one concurrent restart can release this attempt's reservation.
    unlinkSync(child);
    releaseReservation(scratch, join(commonDir(dir), leaderRef + '.lock'));
  } catch {
    // An unrecognized lock or an unverifiable owner is never ours to remove.
  }
}

// Never follow a directory symlink out of the merger when inspecting an
// incoming Git path. A blocked path cannot be a new checkout file.
function checkoutFile(root: string, name: string): string | undefined {
  const parts = name.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return;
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
function setAsideCheckout(merger: string, additions: string[]): void {
  let saved: string | undefined;
  for (const name of additions) {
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

/** Drain serializes Git commands. One timer covers both the mutex wait and every child. */
export function createDrainGit(deadline: number, mergerPath: string, leaderRef: string) {
  let hooksPath: string;
  let leaderLock: string | undefined;
  let scratch: string | undefined;
  let additions: string[] = [];
  let checkout: string[] = [];
  let active: ChildProcessWithoutNullStreams | undefined;
  let windows: ReturnType<typeof startWindowsDrainGit> | undefined;
  let expired = false;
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
      // Let Git remove its index lock. Hooks can close their pipes and ignore TERM,
      // so finish the group even when Git exits before the escalation timer.
      const force = () => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // The detached group may already be gone. Never signal a recycled PID.
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
      };
      void killProcessTree(pid, 'SIGTERM');
      const escalation = setTimeout(force, 50);
      child.stdout.destroy();
      child.stderr.destroy();
      child.once('close', () => {
        clearTimeout(escalation);
        force();
        resolve('drain-timeout');
      });
    }, Math.max(0, deadline - Date.now()));
    timer.unref();
  });

  async function run(cwd: string, args: string[], input?: string): Promise<string> {
    if (expired || Date.now() >= deadline) throw new DrainTimeout();
    const gitDir = cwd === mergerPath ? scratch : undefined;
    // The private Git directory must never become the home of initialized submodules.
    const argv = gitDir
      ? ['-c', 'submodule.recurse=false', '-c', 'core.hooksPath=' + hooksPath, ...args]
      : args;
    try {
      const { status, stdout } = process.platform === 'win32'
        ? await (windows ??= startWindowsDrainGit()).run(cwd, argv, input, gitDir)
        : await runPosix(cwd, argv, input, gitDir);
      if (Date.now() >= deadline) throw new DrainTimeout();
      if (status !== 0) {
        throw Object.assign(new Error(`git ${args[0]} exited ${status}`), { status, stdout });
      }
      return stdout.trimEnd();
    } catch (err) {
      if (expired) throw new DrainTimeout();
      throw err;
    }
  }

  function runPosix(cwd: string, args: string[], input?: string, gitDir?: string) {
    return new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
      // Register the detached group before Git can write. If the runtime
      // died before registration, do not start work after a restart took over.
      // The shell execs Git in place and passes every Git argument verbatim.
      const launch = 'echo "$$" > "$GIT_DIR/git-pid" && kill -0 "$1" && shift && exec git "$@"';
      const child = spawn(gitDir ? '/bin/sh' : 'git', gitDir
        ? ['-c', launch, 'omc-drain', String(process.pid), ...args]
        : args, {
        cwd, windowsHide: true, detached: true,
        env: {
          ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
          ...(gitDir ? { GIT_DIR: gitDir, GIT_WORK_TREE: cwd, GIT_INDEX_FILE: join(gitDir, 'index') } : {}),
        },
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
      child.stdin.end(input);
      child.once('close', status => {
        active = undefined;
        if (failure) return reject(failure);
        if (overflow) return reject(new Error(`git ${args[0]} output too large`));
        resolve({ status, stdout });
      });
    });
  }

  async function prepareCheckout(leaderSha: string, tree: string): Promise<void> {
    if (!scratch) return;
    // Resolve candidates under the same deadline, before the final merge guards.
    const names = await run(mergerPath, [
      'diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', leaderSha, tree, '--',
    ]);
    additions = names.split('\0').filter(Boolean);
  }

  const git: DrainGit = async (cwd, ...args) => {
    if (!scratch && cwd === mergerPath && (args[0] === 'reset' || args[0] === 'read-tree')) {
      const dir = await run(cwd, ['rev-parse', '--absolute-git-dir']);
      const common = commonDir(dir);
      // A gitdir-specific include can select hooks only in the real worktree.
      const hooks = resolve(cwd, await run(cwd, ['rev-parse', '--git-path', 'hooks/']));
      recoverDrainReservation(dir, leaderRef);
      const temp = mkdtempSync(join(dir, 'omc-drain-'));
      try {
        const owner = join(temp, 'owner');
        writeFileSync(owner, JSON.stringify({ host: hostname(), pid: process.pid, name: basename(temp) }));
        writeFileSync(join(temp, 'git-pid'), String(windows?.pid ?? process.pid));
        linkSync(owner, join(dir, 'index.lock'));
        writeFileSync(join(temp, 'commondir'), common + '\n');
        cpSync(join(dir, 'HEAD'), join(temp, 'HEAD'), { verbatimSymlinks: true });
        // Let Git resolve relative includes from the original worktree config.
        if (existsSync(join(dir, 'config.worktree'))) {
          writeFileSync(join(temp, 'config.worktree'), '[include]\n\tpath = ../config.worktree\n');
        }
        const sparse = join(dir, 'info', 'sparse-checkout');
        if (existsSync(sparse)) {
          mkdirSync(join(temp, 'info'));
          copyFileSync(sparse, join(temp, 'info', 'sparse-checkout'));
        }
        linkSharedIndexes(dir, temp);
        // Recovery must never publish a copy interrupted by a runtime crash.
        copyFileSync(join(dir, 'index'), join(temp, 'index.lock'));
        renameSync(join(temp, 'index.lock'), join(temp, 'index'));
        leaderLock = join(common, leaderRef + '.lock');
        hooksPath = installDrainHooks(hooks, temp, leaderRef, leaderLock).split(sep).join('/');
        scratch = temp;
      } catch (err) {
        releaseReservation(temp);
        throw err;
      }
    }
    if (scratch && cwd === mergerPath && args[0] === 'merge' && args[1] === '--no-ff') {
      const missing = additions.filter(name => {
        const path = checkoutFile(cwd, name);
        return path && !lstatSync(path, { throwIfNoEntry: false });
      });
      if (missing.length) {
        // Git may replace the index with identical bytes while refreshing it.
        // Pin the original so only a cancellation needs to compare contents.
        const before = join(scratch, 'before-merge');
        linkSync(join(scratch, 'index'), before);
        checkout = missing;
        try {
          return await run(cwd, args);
        } finally {
          if (!expired) {
            checkout = [];
            unlinkSync(before);
          }
        }
      }
    }
    return run(cwd, args);
  };

  async function dispose(): Promise<void> {
    clearTimeout(timer);
    if (windows) await windows.stop();
    if (!scratch) return;
    try {
      const dir = dirname(scratch);
      if (!sameFile(join(scratch, 'owner'), join(dir, 'index.lock'))) return;
      if (checkout.length && readFileSync(join(scratch, 'before-merge')).equals(readFileSync(join(scratch, 'index')))) {
        setAsideCheckout(mergerPath, checkout);
      }
      installDrainIndex(scratch, dir);
    } finally {
      releaseReservation(scratch, expired ? leaderLock : undefined);
    }
  }

  return { deadline, git, run, timeout, prepareCheckout, dispose };
}
