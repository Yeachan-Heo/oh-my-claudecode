import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { killProcessTree } from '../platform/process-utils.js';

export class DrainTimeout extends Error {}
export type DrainGit = (cwd: string, ...args: string[]) => Promise<string>;

/** Drain serializes Git commands. One timer covers both the mutex wait and every child. */
export function createDrainGit(deadline: number) {
  let active: ChildProcessWithoutNullStreams | undefined;
  let expired = false;
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<'drain-timeout'>(resolve => {
    timer = setTimeout(() => {
      expired = true;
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
      let escalation: ReturnType<typeof setTimeout> | undefined;
      if (process.platform === 'win32') {
        void killProcessTree(pid, 'SIGKILL').then(killed => {
          if (!killed) child.kill('SIGKILL');
        });
      } else {
        void killProcessTree(pid, 'SIGTERM');
        escalation = setTimeout(force, 50);
      }
      child.stdout.destroy();
      child.stderr.destroy();
      child.once('close', () => {
        clearTimeout(escalation);
        if (escalation) force();
        resolve('drain-timeout');
      });
    }, Math.max(0, deadline - Date.now()));
    timer.unref();
  });

  function run(cwd: string, args: string[], input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (expired || Date.now() >= deadline) return reject(new DrainTimeout());
      const child = spawn('git', args, {
        cwd, windowsHide: true, detached: process.platform !== 'win32',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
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
        if (expired || Date.now() >= deadline) return reject(new DrainTimeout());
        if (failure) return reject(failure);
        if (overflow) return reject(new Error(`git ${args[0]} output too large`));
        if (status !== 0) {
          return reject(Object.assign(new Error(`git ${args[0]} exited ${status}`), { status, stdout }));
        }
        resolve(stdout.trimEnd());
      });
    });
  }

  const git: DrainGit = (cwd, ...args) => run(cwd, args);
  return { deadline, git, run, timeout, dispose: () => clearTimeout(timer) };
}
