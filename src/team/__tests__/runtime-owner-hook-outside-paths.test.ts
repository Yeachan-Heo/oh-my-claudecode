// A Git hook can leave the owner's session and the team's directories and still move refs. It keeps the owner's marker, so it
// must fence cleanup, also when it runs another program by now. Agents that Git starts, such as gpg-agent, look the same except for
// their command, and must not.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { inspectServiceOwnerGroup, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { RESIDENT_RUNTIME_INSTANCE_ENV_KEY, readLinuxProcStat } from '../scale-up-descendants.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

const DEAD_OWNER_PID = 2_147_483_647;

describe.skipIf(process.platform !== 'linux')('owner Git hooks outside the team paths', () => {
  const dirs: string[] = [];
  const pids: number[] = [];

  afterEach(() => {
    for (const pid of pids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It has ended.
      }
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const tempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };

  /** Runs `git checkout -b` with a post-checkout hook. A process of the hook leaves its session and works in `outside`. */
  async function runHook(hookBody: (outside: string, pidFile: string) => string): Promise<{ root: string; outside: string; pid: number }> {
    const root = tempDir('omc-hook-root-');
    const outside = tempDir('omc-hook-outside-');
    const pidFile = join(outside, 'pid');
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: 'outside-instance' };
    delete env.GIT_PREFIX;
    const git = (...args: string[]) => execFileSync(
      'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, env, stdio: 'ignore' },
    );
    git('init');
    git('commit', '--allow-empty', '-m', 'base');
    const hook = join(root, '.git', 'hooks', 'post-checkout');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, hookBody(outside, pidFile));
    chmodSync(hook, 0o755);
    git('checkout', '-b', 'next');
    let pid = 0;
    await expect.poll(() => {
      try {
        pid = Number(readFileSync(pidFile, 'utf8').trim());
      } catch {
        return false;
      }
      return pid > 0 && readlinkSync(`/proc/${pid}/cwd`) === outside && readLinuxProcStat(pid)?.session === pid;
    }, { timeout: 5_000 }).toBe(true);
    pids.push(pid);
    return { root, outside, pid };
  }

  const owner = (root: string) => [
    DEAD_OWNER_PID, currentProcessStartIdentity()!, currentStrictProcessStartIdentity()!, [root], 'outside-instance',
  ] as const;

  it('fences on a hook that moved out of the team paths, and ends it', async () => {
    // The hook runs itself again in its own session, so the process in the other directory is still the hook file.
    const { root, pid } = await runHook((outside, pidFile) => [
      '#!/bin/sh',
      'if [ "$1" != detached ]; then setsid sh "$0" detached </dev/null >/dev/null 2>&1 & exit 0; fi',
      `cd '${outside}'`,
      `echo $$ > '${pidFile}'`,
      'while :; do sleep 1; done',
      '',
    ].join('\n'));
    const [ownerPid, started, strictStarted, roots, instance] = owner(root);

    expect(inspectServiceOwnerGroup(ownerPid, started, strictStarted, roots, instance)).toMatchObject({
      status: 'ours-running', pids: expect.arrayContaining([pid]),
    });
    await terminateServiceOwnerProcessGroup(ownerPid, started, strictStarted, 5_000, roots, instance);
    const stat = readLinuxProcStat(pid);
    expect(stat === null || stat.state === 'Z' || stat.state === 'X' || stat.exiting).toBe(true);
    // The hook's last `sleep 1` can outlive it for a moment, and it counts as a helper until then.
    await expect.poll(
      () => inspectServiceOwnerGroup(ownerPid, started, strictStarted, roots, instance).status, { timeout: 5_000 },
    ).toBe('stopped');
  }, 20_000);

  it('keeps a foreground hook helper that execs outside the team paths inconclusive', async () => {
    const root = tempDir('omc-helper-root-');
    const outside = tempDir('omc-helper-outside-');
    const pidFile = join(outside, 'pid');
    const helper = join(root, 'helper.py');
    writeFileSync(helper, `
import os, time
os.setsid()
os.chdir(${JSON.stringify(outside)})
with open(${JSON.stringify(pidFile)}, 'w') as handle:
    handle.write(str(os.getpid()))
while True:
    time.sleep(1)
`);
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: 'outside-instance' };
    delete env.GIT_PREFIX;
    const git = (...args: string[]) => execFileSync(
      'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, env, stdio: 'ignore' },
    );
    git('init');
    git('commit', '--allow-empty', '-m', 'base');
    const hook = join(root, '.git', 'hooks', 'post-checkout');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nexec python3 '${helper}'\n`);
    chmodSync(hook, 0o755);
    const gitChild: ChildProcess = spawn('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'checkout', '-b', 'next'], {
      cwd: root, env, stdio: 'ignore',
    });
    let pid = 0;
    try {
      await expect.poll(() => {
        try {
          pid = Number(readFileSync(pidFile, 'utf8').trim());
        } catch {
          return false;
        }
        return pid > 0 && readlinkSync(`/proc/${pid}/cwd`) === outside
          && readLinuxProcStat(pid)?.session === pid;
      }, { timeout: 5_000 }).toBe(true);
      pids.push(pid);
      const [ownerPid, started, strictStarted, roots, instance] = owner(root);

      expect(inspectServiceOwnerGroup(ownerPid, started, strictStarted, roots, instance)).toMatchObject({ status: 'unknown' });
      await expect(terminateServiceOwnerProcessGroup(ownerPid, started, strictStarted, 5_000, roots, instance)).resolves.toBe('unknown');
      expect(readLinuxProcStat(pid)?.state).toMatch(/^[^ZX]$/);
    } finally {
      try {
        if (pid > 0) process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
      try {
        gitChild.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
  }, 20_000);

  // Root can read every process, so nothing is hidden from it.
  it.skipIf(process.getuid?.() === 0).each([
    ['is the hook file, also after Git has ended', 'hook'],
    ['is a program that the hook became, while Git waits for it', 'helper'],
  ])('waits for a process that hides its directory and environment and %s', async (_name, kind) => {
    const root = tempDir('omc-hidden-root-');
    const outside = tempDir('omc-hidden-outside-');
    const pidFile = join(outside, 'pid');
    const program = [
      'import ctypes, os, time',
      'os.setsid()',
      `os.chdir(${JSON.stringify(outside)})`,
      'ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)',
      `with open(${JSON.stringify(pidFile)}, 'w') as handle:`,
      '    handle.write(str(os.getpid()))',
      'while True:',
      '    time.sleep(1)',
      '',
    ].join('\n');
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: 'outside-instance' };
    delete env.GIT_PREFIX;
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    for (const args of [['init'], ['commit', '--allow-empty', '-m', 'base']]) execFileSync('git', [...identity, ...args], { cwd: root, env, stdio: 'ignore' });
    const hook = join(root, '.git', 'hooks', 'post-checkout');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    if (kind === 'hook') writeFileSync(hook, `#!/usr/bin/env python3\n${program}`);
    else {
      writeFileSync(join(root, 'helper.py'), program);
      writeFileSync(hook, `#!/bin/sh\nexec python3 '${join(root, 'helper.py')}'\n`);
    }
    chmodSync(hook, 0o755);
    const gitChild = spawn('git', [...identity, 'checkout', '-b', 'next'], { cwd: root, env, stdio: 'ignore' });
    const gitEnded = new Promise((done) => gitChild.once('exit', done));
    pids.push(gitChild.pid!);
    let pid = 0;
    await expect.poll(() => {
      try {
        pid = Number(readFileSync(pidFile, 'utf8'));
      } catch {
        return false;
      }
      return pid > 0;
    }, { timeout: 5_000 }).toBe(true);
    pids.push(pid);
    expect(() => readFileSync(`/proc/${pid}/environ`)).toThrow(/EACCES/);
    expect(() => readlinkSync(`/proc/${pid}/cwd`)).toThrow(/EACCES/);
    const [ownerPid, started, strictStarted, roots, instance] = owner(root);
    const waits = async (): Promise<void> => {
      expect(inspectServiceOwnerGroup(ownerPid, started, strictStarted, roots, instance).status).toBe('unknown');
      await expect(terminateServiceOwnerProcessGroup(ownerPid, started, strictStarted, 1_000, roots, instance)).resolves.toBe('unknown');
      expect(readLinuxProcStat(pid)?.state).toMatch(/^[^ZX]$/);
    };

    await waits();
    expect(gitChild.exitCode).toBeNull();
    if (kind === 'hook') {
      gitChild.kill('SIGKILL');
      await gitEnded;
      await waits();
    }
    process.kill(pid, 'SIGKILL');
    await gitEnded;
    await expect.poll(
      () => inspectServiceOwnerGroup(ownerPid, started, strictStarted, roots, instance).status, { timeout: 5_000 },
    ).toBe('stopped');
  }, 30_000);

  it.each([
    ['does not block on or end an agent', 'gpg-agent', 'stopped'],
    ['waits for a helper that a hook became, without ending it,', 'helper', 'unknown'],
  ])('%s outside the team paths', async (_name, command, status) => {
    const { root, pid } = await runHook((outside, pidFile) => [
      '#!/bin/sh',
      `cd '${outside}'`,
      `cp "$(command -v sleep)" ./${command}`,
      `setsid sh -c 'echo $$ > "${pidFile}"; exec ./${command} 60' </dev/null >/dev/null 2>&1 &`,
      '',
    ].join('\n'));
    await expect.poll(() => readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0]).toBe(`./${command}`);
    const environment = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    expect(environment).toContain(`${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=outside-instance`);
    expect(environment.some((entry) => entry.startsWith('GIT_PREFIX='))).toBe(true);
    const [ownerPid, started, strictStarted, roots, instance] = owner(root);

    expect(inspectServiceOwnerGroup(ownerPid, started, strictStarted, roots, instance).status).toBe(status);
    await terminateServiceOwnerProcessGroup(ownerPid, started, strictStarted, 1_000, roots, instance);
    expect(readLinuxProcStat(pid)?.state).toMatch(/^[^ZX]$/);
  }, 20_000);
});
