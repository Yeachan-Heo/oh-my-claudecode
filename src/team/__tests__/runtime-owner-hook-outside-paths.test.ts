import { randomUUID } from 'node:crypto';
// A Git hook can leave the owner's session and the team's directories and still move refs. It keeps the owner's marker, so it
// must fence cleanup, also when it runs another program by now. Agents that Git starts, such as gpg-agent, look the same except for
// their command, and must not.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { endVerifiedHooks, hookDescendants } from '../runtime-owner-fenced-hooks.js';
import { inspectServiceOwnerGroup, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { RESIDENT_RUNTIME_INSTANCE_ENV_KEY, readLinuxBootId, readLinuxProcStat } from '../scale-up-descendants.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { hasChildren, startOwnerWithMovingHook } from './helpers/moving-hook.js';

/** Test files run at the same time: with a shared ID, one would find and end the hooks of the other. */
const INSTANCE_ID = `outside-instance-${randomUUID()}`;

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
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE_ID };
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
    DEAD_OWNER_PID, currentProcessStartIdentity()!, currentStrictProcessStartIdentity()!, [root], INSTANCE_ID,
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

  it.each([
    ['a foreground hook helper that execs outside the team paths', 'outside', 'nothing'],
    ['a foreground hook helper that cleared the marker', 'inside', 'everything'],
    ['a foreground hook helper that cleared the marker outside the team paths', 'outside', 'everything'],
    ['a foreground hook helper that removed GIT_PREFIX outside the team paths', 'outside', 'GIT_PREFIX'],
    ['a foreground hook helper that removed GIT_PREFIX and has its own terminal', 'terminal inside', 'GIT_PREFIX'],
    ['a foreground hook helper that cleared the marker and has its own terminal', 'terminal inside', 'everything'],
    ['a foreground hook helper that has no environment and its own terminal', 'terminal inside', 'PATH too'],
  ])('keeps %s inconclusive', async (_name, place, cleared) => {
    const root = tempDir('omc-helper-root-');
    const outside = place === 'outside' ? tempDir('omc-helper-outside-') : root;
    const pidFile = join(outside, 'pid');
    const helper = join(root, 'helper.py');
    writeFileSync(helper, `
import os, sys, time
cleared = '${cleared}'
if len(sys.argv) == 1:
    os.setsid()
    if cleared != 'nothing':
        kept = {k: v for k, v in os.environ.items() if cleared != 'PATH too' and (k == 'PATH' or cleared != 'everything' and k != cleared)}
        os.execve(sys.executable, [sys.executable, __file__, 'again'], kept)
if '${place}' == 'terminal inside':
    opened = os.openpty()
    terminal = os.open(os.ttyname(opened[1]), os.O_RDWR)
os.chdir(${JSON.stringify(outside)})
with open(${JSON.stringify(pidFile)}, 'w') as handle:
    handle.write(str(os.getpid()))
while True:
    time.sleep(1)
`);
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE_ID };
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

  it.each(['only its Git shows', 'its environment shows'])('keeps the owner while %s that a process above a terminal is a hook', async (shownBy) => {
    const root = tempDir('omc-hook-above-terminal-');
    const files = { hook: join(root, 'hook.pid'), terminal: join(root, 'terminal.pid') };
    const script = join(root, 'hook.cjs');
    writeFileSync(script, `
      require('node:fs').writeFileSync(${JSON.stringify(files.hook)}, String(process.pid));
      require('node:child_process').spawn('script', ['-qec', 'echo $$ > ${files.terminal}; exec ./gpg-agent -c "read -rt 60 <>./wait"', '/dev/null'], { stdio: 'ignore' });
      setInterval(() => {}, 1000);
    `);
    // The program in the terminal is an agent, which cleanup does not wait for, so it does not show the hook either.
    execFileSync('sh', ['-c', 'cp "$(command -v bash)" ./gpg-agent && mkfifo ./wait'], { cwd: root });
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE_ID };
    delete env.GIT_PREFIX;
    const git = (...args: string[]) => execFileSync(
      'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, env, stdio: 'ignore' },
    );
    git('init');
    git('commit', '--allow-empty', '-m', 'base');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(root, '.git', 'hooks', 'post-checkout'),
      `#!/bin/sh\n${shownBy === 'only its Git shows' ? 'unset GIT_PREFIX\n' : ''}exec setsid '${process.execPath}' '${script}' </dev/null >/dev/null 2>&1\n`, { mode: 0o755 });
    const child = spawn(process.execPath, ['-e', `
      require('node:child_process').spawn('git', ['checkout', '-b', 'next'], { stdio: 'ignore' });
      setInterval(() => {}, 1000);
    `], { cwd: root, env, detached: true, stdio: 'ignore' });
    const ownerPid = child.pid!;
    pids.push(ownerPid);
    const readPid = (file: string): number => {
      try {
        return Number(readFileSync(file, 'utf8').trim());
      } catch {
        return 0;
      }
    };
    await expect.poll(() => (readPid(files.terminal) > 0 ? readLinuxProcStat(readPid(files.terminal))?.tty ?? 0 : 0), { timeout: 10_000 }).not.toBe(0);
    await expect.poll(() => readFileSync(`/proc/${readPid(files.terminal)}/cmdline`, 'utf8').split('\0')[0]).toBe('./gpg-agent');
    const hook = readPid(files.hook);
    pids.push(hook, readPid(files.terminal));
    expect(readLinuxProcStat(hook)).toMatchObject({ session: hook, tty: 0 });
    const ticks = readLinuxProcStat(ownerPid)!.startTicks;
    const identity = [ownerPid, `linux:${ticks}`, `linux:${readLinuxBootId()}:${ticks}`] as const;
    const terminate = (deadlineMs: number) => terminateServiceOwnerProcessGroup(...identity, deadlineMs, [root], INSTANCE_ID);

    await expect(terminate(1_000)).resolves.toBe('unknown');
    for (const pid of [ownerPid, hook]) expect(readLinuxProcStat(pid)?.state).toMatch(/^[^ZX]$/);
    expect(inspectServiceOwnerGroup(...identity, [root], INSTANCE_ID).status).not.toBe('stopped');

    // The program between the hook and the terminal has the same environment.
    const between = readLinuxProcStat(readPid(files.terminal))!.ppid;
    pids.push(between);
    for (const pid of [hook, between]) process.kill(pid, 'SIGKILL');
    await expect(terminate(10_000)).resolves.toBe('terminated');
    expect(readLinuxProcStat(ownerPid)?.state ?? 'X').toMatch(/^[ZX]$/);
  }, 30_000);

  it.each([
    ['no child', 'runs'], ['a child', 'runs'], ['a detached child', 'runs'], ['no child', 'has ended'], ['a detached child', 'has ended'],
    ['a detached child without the marker', 'runs'],
  ] as const)('ends a hook that moves out of the team paths while its owner and Git are ended, with %s, when the hook that started it %s', async (kind, hook) => {
    const root = tempDir('omc-moving-hook-');
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE_ID };
    delete env.GIT_PREFIX;
    const { owner: child, helperPid, childPid, hasMoved } = startOwnerWithMovingHook(root, tempDir('omc-moving-hook-outside-'), env, kind, hook);
    pids.push(child.pid!);
    await expect.poll(helperPid, { timeout: 10_000 }).toBeGreaterThan(0);
    const helper = helperPid();
    pids.push(helper);
    if (hook === 'has ended') await expect.poll(() => hasChildren(child.pid!), { timeout: 10_000 }).toBe(false);
    const ticks = readLinuxProcStat(child.pid!)!.startTicks;
    const identity = [child.pid!, `linux:${ticks}`, `linux:${readLinuxBootId()}:${ticks}`] as const;
    await expect(terminateServiceOwnerProcessGroup(...identity, 10_000, [root], INSTANCE_ID)).resolves.toBe('terminated');
    if (childPid() > 0) pids.push(childPid());
    expect(readLinuxProcStat(helper)?.state ?? 'X', `moved: ${hasMoved()}`).toMatch(/^[ZX]$/);
    if (childPid() > 0) expect(readLinuxProcStat(childPid())?.state ?? 'X').toMatch(/^[ZX]$/);
  }, 30_000);

  it('ends a hook found before that has cleared its marker', async () => {
    const hook = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: tempDir('omc-hook-cleared-'), env: {}, detached: true, stdio: 'ignore' });
    pids.push(hook.pid!);
    const member = {
      pid: hook.pid!, session: hook.pid!, startTicks: readLinuxProcStat(hook.pid!)!.startTicks, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE_ID}`, startedByGit: true,
    };
    expect(endVerifiedHooks([member])).toBe('killed');
    await expect.poll(() => readLinuxProcStat(hook.pid!)?.state ?? 'X').toMatch(/^[ZX]$/);
  });

  it.each(['the same process', 'another process'])('knows a hook of a failed shutdown in the next one by %s, also after it left the team paths', async (by) => {
    const root = tempDir('omc-retried-hook-');
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE_ID };
    delete env.GIT_PREFIX;
    const { owner: child, helperPid, hasMoved } = startOwnerWithMovingHook(root, tempDir('omc-retried-hook-outside-'), env);
    pids.push(child.pid!);
    await expect.poll(helperPid, { timeout: 10_000 }).toBeGreaterThan(0);
    const helper = helperPid();
    pids.push(helper);
    const ticks = readLinuxProcStat(child.pid!)!.startTicks;
    const identity = [child.pid!, `linux:${ticks}`, `linux:${readLinuxBootId()}:${ticks}`] as const;
    const kill = process.kill.bind(process);
    const refused = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal !== 0) throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      return kill(pid, signal);
    });
    try {
      await expect(terminateServiceOwnerProcessGroup(...identity, 1_000, [root], INSTANCE_ID)).resolves.not.toMatch(/^(?:terminated|already-dead)$/);
    } finally {
      refused.mockRestore();
    }
    process.kill(-child.pid!, 'SIGKILL');
    await expect.poll(hasMoved, { timeout: 10_000 }).toBe(true);
    // Modules loaded again have nothing in memory, as in another process.
    if (by === 'another process') vi.resetModules();
    const next = await import('../runtime-owner-process-tree.js');
    await expect.poll(() => next.inspectServiceOwnerGroup(...identity, [root], INSTANCE_ID), { timeout: 10_000 })
      .toEqual({ status: 'ours-running', pids: [helper], leaderAlive: false });
    await expect(next.terminateServiceOwnerProcessGroup(...identity, 10_000, [root], INSTANCE_ID)).resolves.toBe('terminated');
    expect(readLinuxProcStat(helper)?.state ?? 'X').toMatch(/^[ZX]$/);
    expect(next.inspectServiceOwnerGroup(...identity, [root], INSTANCE_ID).status).toBe('stopped');
  }, 40_000);

  it('knows a child of such a hook that only an inspection found, once the hook has ended', async () => {
    const root = tempDir('omc-inspected-child-');
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE_ID };
    delete env.GIT_PREFIX;
    const { owner: child, helperPid, childPid, hasMoved } = startOwnerWithMovingHook(
      root, tempDir('omc-inspected-child-outside-'), env, 'a detached child without the marker',
    );
    pids.push(child.pid!);
    await expect.poll(helperPid, { timeout: 10_000 }).toBeGreaterThan(0);
    const helper = helperPid();
    pids.push(helper);
    const ticks = readLinuxProcStat(child.pid!)!.startTicks;
    const identity = [child.pid!, `linux:${ticks}`, `linux:${readLinuxBootId()}:${ticks}`] as const;
    const kill = process.kill.bind(process);
    const refused = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal !== 0) throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      return kill(pid, signal);
    });
    try {
      await expect(terminateServiceOwnerProcessGroup(...identity, 1_000, [root], INSTANCE_ID)).resolves.not.toMatch(/^(?:terminated|already-dead)$/);
    } finally {
      refused.mockRestore();
    }
    process.kill(-child.pid!, 'SIGKILL');
    await expect.poll(hasMoved, { timeout: 10_000 }).toBe(true);
    const started = childPid();
    pids.push(started);
    await expect.poll(() => inspectServiceOwnerGroup(...identity, [root], INSTANCE_ID), { timeout: 10_000 })
      .toEqual({ status: 'ours-running', pids: [helper, started], leaderAlive: false });
    process.kill(helper, 'SIGKILL');
    await expect.poll(() => readLinuxProcStat(helper)?.state ?? 'X').toMatch(/^[ZX]$/);
    await expect(terminateServiceOwnerProcessGroup(...identity, 10_000, [root], INSTANCE_ID)).resolves.toBe('terminated');
    expect(readLinuxProcStat(started)?.state ?? 'X').toMatch(/^[ZX]$/);
  }, 40_000);

  it.each([
    ['in its session after it has ended', false, true],
    ['in another session while it runs', true, false],
  ])('finds a child of a hook found before, %s', async (_name, detached, ended) => {
    const root = tempDir('omc-hook-descendant-');
    const [hook, child] = await startWithChild(process.execPath, root, markedEnv(false), 'its environment', detached);
    const member = {
      pid: hook, session: hook, startTicks: readLinuxProcStat(hook)!.startTicks, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE_ID}`, startedByGit: true,
    };
    if (ended) {
      process.kill(hook, 'SIGKILL');
      // While it is a zombie, its start time shows whose the session is.
      await expect.poll(() => readLinuxProcStat(hook)).toBeNull();
    }
    const found = hookDescendants([member]);
    expect(found.map(({ pid }) => pid)).toEqual([child]);
    // Another process that got the PID of the hook has children of its own. Once it has ended too, only the marker shows whose they are.
    expect(hookDescendants([{ ...member, startTicks: member.startTicks - 1 }])).toEqual(ended ? found : []);
    expect(endVerifiedHooks(found)).toBe('killed');
    await expect.poll(() => readLinuxProcStat(child)?.state ?? 'X').toMatch(/^[ZX]$/);
  }, 20_000);

  it('cannot tell whose a process without the marker is in the session of an ended hook, unless one is known there', async () => {
    const root = tempDir('omc-hook-session-');
    const hook = spawn(process.execPath, ['-e', `
      const start = () => require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', env: {} }).pid;
      console.log(JSON.stringify([start(), start()]));
      setInterval(() => {}, 1000);
    `], { cwd: root, env: markedEnv(false), detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    pids.push(hook.pid!);
    const children = JSON.parse(String((await once(hook.stdout!, 'data'))[0])) as [number, number];
    pids.push(...children);
    const memberOf = (pid: number) => ({
      pid, session: hook.pid!, startTicks: readLinuxProcStat(pid)!.startTicks, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE_ID}`, startedByGit: true,
    });
    const [member, known] = [memberOf(hook.pid!), memberOf(children[0])];
    process.kill(hook.pid!, 'SIGKILL');
    await expect.poll(() => readLinuxProcStat(hook.pid!)).toBeNull();
    expect(() => hookDescendants([member])).toThrow('Nothing shows whether a hook started process');
    // The same PID with another start time is not the known child.
    expect(() => hookDescendants([member, { ...known, startTicks: known.startTicks - 1 }])).toThrow('Nothing shows whether a hook started process');
    expect(hookDescendants([member, known]).map(({ pid }) => pid)).toEqual([children[1]]);
  }, 20_000);

  it('takes no child of an ended process that only had the PID of a hook', async () => {
    // Its parent never reads its exit, so it stays a zombie.
    const script = "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); setInterval(() => {}, 1000);";
    const parent = spawn('sh', ['-c', 'setsid "$0" -e "$1" & exec sleep 60', process.execPath, script], { cwd: tempDir('omc-hook-zombie-'), env: { PATH: process.env.PATH }, stdio: 'ignore' });
    pids.push(parent.pid!);
    const childrenOf = (pid: number): number[] => execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).split('\n')
      .map((row) => row.trim().split(/\s+/).map(Number)).filter(([, ppid]) => ppid === pid).map(([pid]) => pid!);
    await expect.poll(() => childrenOf(parent.pid!).filter((pid) => readLinuxProcStat(pid)?.session === pid), { timeout: 10_000 }).toHaveLength(1);
    const [leader] = childrenOf(parent.pid!);
    pids.push(leader!);
    await expect.poll(() => childrenOf(leader!), { timeout: 10_000 }).toHaveLength(1);
    const [child] = childrenOf(leader!);
    pids.push(child!);
    const startTicks = readLinuxProcStat(leader!)!.startTicks;
    process.kill(leader!, 'SIGKILL');
    await expect.poll(() => readLinuxProcStat(leader!)?.state).toBe('Z');
    const member = { pid: leader!, session: leader!, startTicks, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE_ID}`, startedByGit: true };
    expect(hookDescendants([member]).map(({ pid }) => pid)).toEqual([child]);
    expect(hookDescendants([{ ...member, startTicks: startTicks - 1 }])).toEqual([]);
  }, 30_000);

  it('does not end a hook found before if it has a terminal below it or is an agent by now', async () => {
    const root = tempDir('omc-verified-hook-');
    const terminalFile = join(root, 'terminal.pid');
    const env = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE_ID };
    const start = async (command: string, args: string[]) => {
      const child = spawn(command, args, { cwd: root, env, detached: true, stdio: 'ignore' });
      pids.push(child.pid!);
      const { startTicks } = readLinuxProcStat(child.pid!)!;
      return { pid: child.pid!, session: child.pid!, startTicks, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE_ID}`, startedByGit: true };
    };
    const above = await start(process.execPath, ['-e', `
      require('node:child_process').spawn('script', ['-qec', 'echo $$ > ${terminalFile}; exec sleep 60', '/dev/null'], { stdio: 'ignore' });
      setInterval(() => {}, 1000);
    `]);
    symlinkSync(process.execPath, join(root, 'gpg-agent'));
    const agent = await start(join(root, 'gpg-agent'), ['-e', 'setInterval(() => {}, 1000)']);
    await expect.poll(() => {
      try {
        return readLinuxProcStat(Number(readFileSync(terminalFile, 'utf8').trim()))?.tty ?? 0;
      } catch {
        return 0;
      }
    }, { timeout: 10_000 }).not.toBe(0);
    pids.push(Number(readFileSync(terminalFile, 'utf8').trim()));
    expect(endVerifiedHooks([above])).toBe('unknown');
    // A tmux server that the owner started itself can get its first terminal after the scan.
    expect(endVerifiedHooks([{ ...above, startedByGit: false }])).toBe('none');
    expect(endVerifiedHooks([agent])).toBe('none');
    for (const { pid } of [above, agent]) expect(readLinuxProcStat(pid)?.state).toMatch(/^[^ZX]$/);
  }, 20_000);

  /** Starts a marked process in a session of its own, with a child. */
  async function startWithChild(program: string, root: string, env: NodeJS.ProcessEnv, childHas: 'no environment' | 'its environment', detached = false): Promise<[number, number]> {
    const child = spawn(program, ['-e', `
      const child = require('node:child_process').spawn(${JSON.stringify(process.execPath)}, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore', detached: ${detached}, ${childHas === 'no environment' ? 'env: {}' : ''}
      });
      console.log(child.pid);
      setInterval(() => {}, 1000);
    `], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    pids.push(child.pid!);
    const childPid = Number(String((await once(child.stdout!, 'data'))[0]).trim());
    pids.push(childPid);
    await expect.poll(() => readLinuxProcStat(childPid)?.session).toBe(detached ? childPid : child.pid);
    return [child.pid!, childPid];
  }
  const markedEnv = (isHook: boolean): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE_ID };
    delete env.GIT_PREFIX;
    return isHook ? { ...env, GIT_PREFIX: '' } : env;
  };

  it.each([
    ['waits for a hook', 'node', true, 'unknown', 'unknown'],
    ['waits for a Git process of the owner', 'git', false, 'unknown', 'unknown'],
    ['does not wait for another program of the owner', 'node', false, 'stopped', 'already-dead'],
  ] as const)('%s that runs the shutdown itself, and never ends it', async (_name, program, isHook, status, result) => {
    const root = tempDir('omc-hook-runs-shutdown-');
    const file = join(tempDir('omc-hook-program-'), program);
    symlinkSync(process.execPath, file);
    const [parent, child] = await startWithChild(file, root, markedEnv(isHook), 'no environment');
    const [ownerPid, started, strictStarted, roots, instance] = owner(root);
    const own = Object.getOwnPropertyDescriptor(process, 'pid')!;
    Object.defineProperty(process, 'pid', { ...own, value: child });
    try {
      expect(inspectServiceOwnerGroup(ownerPid, started, strictStarted, roots, instance).status).toBe(status);
      await expect(terminateServiceOwnerProcessGroup(ownerPid, started, strictStarted, 1_000, roots, instance)).resolves.toBe(result);
    } finally {
      Object.defineProperty(process, 'pid', own);
    }
    expect(readLinuxProcStat(parent)?.state).toMatch(/^[^ZX]$/);
  }, 20_000);

  it('finds and ends a hook whose child got the PID of the owner', async () => {
    const root = tempDir('omc-hook-child-reuse-');
    const [hook, child] = await startWithChild(process.execPath, root, markedEnv(true), 'its environment');
    const [, started, strictStarted, roots, instance] = owner(root);
    expect(inspectServiceOwnerGroup(child, started, strictStarted, roots, instance)).toMatchObject({
      status: 'ours-running', pids: expect.arrayContaining([hook]),
    });
    await expect(terminateServiceOwnerProcessGroup(child, started, strictStarted, 5_000, roots, instance)).resolves.toBe('terminated');
    await expect.poll(() => readLinuxProcStat(hook)?.state ?? 'X').toMatch(/^[ZX]$/);
  }, 20_000);

  it('waits for a child of a hook that got the PID of the owner and has its own session, and never ends it', async () => {
    const root = tempDir('omc-hook-session-reuse-');
    const [hook, child] = await startWithChild(process.execPath, root, markedEnv(true), 'its environment', true);
    process.kill(hook, 'SIGKILL');
    await expect.poll(() => readLinuxProcStat(hook)?.state ?? 'X').toMatch(/^[ZX]$/);
    const [, started, strictStarted, roots, instance] = owner(root);
    expect(inspectServiceOwnerGroup(child, started, strictStarted, roots, instance).status).toBe('unknown');
    await expect(terminateServiceOwnerProcessGroup(child, started, strictStarted, 1_000, roots, instance)).resolves.toBe('unknown');
    expect(readLinuxProcStat(child)?.state).toMatch(/^[^ZX]$/);
  }, 20_000);

  it.each([
    ['does not block on or end an agent outside the team paths', 'gpg-agent', 'stopped', false],
    ['does not block on or end an agent in a team path', 'gpg-agent', 'stopped', true],
    ['does not block on or end a credential cache in a team path', 'git-credential-cache--daemon', 'stopped', true],
    ['waits for a helper that a hook became outside the team paths, without ending it', 'helper', 'unknown', false],
  ])('%s', async (_name, command, status, inTeam) => {
    const { root, outside: place, pid } = await runHook((outside, pidFile) => [
      '#!/bin/sh',
      `cd '${outside}'`,
      // Not a copy of `sleep`: where that is a multi-call program, as in Ubuntu 26.04, it ends at once under another name.
      `cp "$(command -v bash)" ./${command}`,
      'mkfifo ./wait',
      `setsid sh -c 'echo $$ > "${pidFile}"; exec ./${command} -c "read -rt 60 <>./wait"' </dev/null >/dev/null 2>&1 &`,
      '',
    ].join('\n'));
    await expect.poll(() => readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0]).toBe(`./${command}`);
    const environment = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    expect(environment).toContain(`${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE_ID}`);
    expect(environment.some((entry) => entry.startsWith('GIT_PREFIX='))).toBe(true);
    const [ownerPid, started, strictStarted, [team], instance] = owner(root);
    const roots = inTeam ? [team!, place] : [team!];

    expect(inspectServiceOwnerGroup(ownerPid, started, strictStarted, roots, instance).status).toBe(status);
    await terminateServiceOwnerProcessGroup(ownerPid, started, strictStarted, 1_000, roots, instance);
    expect(readLinuxProcStat(pid)?.state).toMatch(/^[^ZX]$/);
  }, 20_000);
});
