import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants, copyFileSync, existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startWindowsDrainGit } from './windows-drain-git.js';
import { killProcessTree } from '../platform/process-utils.js';

export class DrainTimeout extends Error {}
export type DrainGit = (cwd: string, ...args: string[]) => Promise<string>;

/** Drain serializes Git commands. One timer covers both the mutex wait and every child. */
export function createDrainGit(deadline: number, mergerPath: string) {
  let index: string | undefined;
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
    const indexFile = index && cwd === mergerPath ? index + '.lock' : undefined;
    try {
      const { status, stdout } = process.platform === 'win32'
        ? await (windows ??= startWindowsDrainGit()).run(cwd, args, input, indexFile)
        : await runPosix(cwd, args, input, indexFile);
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

  function runPosix(cwd: string, args: string[], input?: string, indexFile?: string) {
    return new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn('git', args, {
        cwd, windowsHide: true, detached: true,
        env: {
          ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
          ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}),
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
    if (!index && cwd === mergerPath && (args[0] === 'reset' || args[0] === 'read-tree')) {
      // Reserve the scratch index exclusively. Git writes its own lock alongside
      // our copy, so a forced exit never requires guessing who owns index.lock.
      const path = join(await run(cwd, ['rev-parse', '--absolute-git-dir']), 'index');
      if (existsSync(path + '.lock.lock')) throw new Error('Merger index is locked');
      copyFileSync(path, path + '.lock', constants.COPYFILE_EXCL);
      index = path;
    }
    return run(cwd, args);
  };

  async function dispose(): Promise<void> {
    clearTimeout(timer);
    if (windows) await windows.stop();
    if (!index) return;
    rmSync(index + '.lock.lock', { force: true });
    renameSync(index + '.lock', index);
  }

  return { deadline, git, run, timeout, dispose };
}
