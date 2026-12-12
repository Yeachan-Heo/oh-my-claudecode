import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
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

/** Drain serializes Git commands. One timer covers both the mutex wait and every child. */
export function createDrainGit(deadline: number, mergerPath: string) {
  let scratch: string | undefined;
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
    try {
      const { status, stdout } = process.platform === 'win32'
        ? await (windows ??= startWindowsDrainGit()).run(cwd, args, input, gitDir)
        : await runPosix(cwd, args, input, gitDir);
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
      const child = spawn('git', args, {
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

  const git: DrainGit = async (cwd, ...args) => {
    if (!scratch && cwd === mergerPath && (args[0] === 'reset' || args[0] === 'read-tree')) {
      // Reserve index.lock exclusively and use it as a private Git directory.
      // The merger shares branches and objects, but a killed reference hook
      // leaves worktree-local locks (e.g. ORIG_HEAD.lock) only in our directory.
      const dir = await run(cwd, ['rev-parse', '--absolute-git-dir']);
      const common = resolve(dir, readFileSync(join(dir, 'commondir'), 'utf8').trim());
      const lock = join(dir, 'index.lock');
      mkdirSync(lock, { mode: 0o700 });
      try {
        writeFileSync(join(lock, 'commondir'), common + '\n');
        copyFileSync(join(dir, 'HEAD'), join(lock, 'HEAD'));
        const config = join(dir, 'config.worktree');
        if (existsSync(config)) copyFileSync(config, join(lock, 'config.worktree'));
        linkSharedIndexes(dir, lock);
        copyFileSync(join(dir, 'index'), join(lock, 'index'));
        scratch = lock;
      } catch (err) {
        rmSync(lock, { recursive: true, force: true });
        throw err;
      }
    }
    return run(cwd, args);
  };

  async function dispose(): Promise<void> {
    clearTimeout(timer);
    if (windows) await windows.stop();
    if (!scratch) return;
    try {
      const dir = join(scratch, '..');
      linkSharedIndexes(scratch, dir);
      renameSync(join(scratch, 'index'), join(dir, 'index'));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  return { deadline, git, run, timeout, dispose };
}
