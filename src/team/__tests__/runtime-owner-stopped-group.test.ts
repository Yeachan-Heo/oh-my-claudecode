/** A process that a hook starts right before the first signal to the owner's group, when the last look for hooks is over. */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ listFails: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      if (fault.listFails && String(args[0]) === '/proc') throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
      return actual.readdirSync(...args);
    }) as typeof actual.readdirSync,
  };
});

import { isServiceOwnerGroupConfirmedStopped, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { unfinishedHooksOf } from '../runtime-owner-unfinished-hooks.js';
import { RESIDENT_RUNTIME_INSTANCE_ENV_KEY, readLinuxProcStat } from '../scale-up-descendants.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

const INSTANCE = 'stopped-group-instance';
const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const stateOf = (pid: number): string => readLinuxProcStat(pid)?.state ?? 'X';

describe.runIf(process.platform === 'linux')('what a process in the group of the owner starts right before the group is signalled', () => {
  const started: number[] = [];
  const folders: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    fault.listFails = false;
    for (const pid of started.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It has ended.
      }
    }
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  /**
   * An owner with a process in its group, a Git hook or its own, that starts a detached one without the marker when told to.
   * A 'detached hook' has left the session of the owner, and ends itself after that start. So does a 'terminal hook', which has a terminal by
   * now and no longer has the marker: only the record of an earlier shutdown names it.
   */
  async function startOwner(parent: 'hook' | 'detached hook' | 'terminal hook' | 'own process') {
    const isOutside = parent === 'detached hook' || parent === 'terminal hook';
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-stopped-group-')));
    const files = realpathSync(mkdtempSync(join(tmpdir(), 'omc-stopped-group-files-')));
    folders.push(root, files);
    const [script, ready, go, child] = [join(files, 'parent.cjs'), join(files, 'ready'), join(files, 'go'), join(files, 'child')];
    writeFileSync(script, `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(go)})) return;
        clearInterval(timer);
        const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', env: { PATH: process.env.PATH } });
        fs.writeFileSync(${JSON.stringify(child + '.new')}, String(helper.pid));
        fs.renameSync(${JSON.stringify(child + '.new')}, ${JSON.stringify(child)});
        ${isOutside ? 'process.exit(0)' : 'setInterval(() => {}, 1000)'};
      }, 1);
    `);
    const env = { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE };
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, stdio: 'ignore' });
    git('init');
    git('commit', '--allow-empty', '-m', 'base');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(root, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\nexec ${parent === 'detached hook' ? 'setsid ' : ''}'${process.execPath}' '${script}'\n`, { mode: 0o755 });
    const command = { 'own process': [process.execPath, [script]], 'terminal hook': ['sleep', ['60']] }[parent as string] ?? ['git', ['checkout', '-b', 'next']];
    const owner = spawn(process.execPath, ['-e', `
      require('node:child_process').spawn(...${JSON.stringify(command)}, { stdio: 'ignore' });
      setInterval(() => {}, 1000);
    `], { cwd: root, env, detached: true, stdio: 'ignore' });
    started.push(owner.pid!);
    if (parent === 'terminal hook') {
      spawn('script', ['-qec', `exec '${process.execPath}' '${script}'`, '/dev/null'], { cwd: files, env: { PATH: process.env.PATH }, detached: true, stdio: 'ignore' });
    }
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10_000 });
    const parentPid = Number(readFileSync(ready, 'utf8'));
    started.push(parentPid);

    const kill = process.kill.bind(process);
    let told = false;
    let childPid = 0;
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -owner.pid! && signal !== 0 && !told) {
        told = true;
        writeFileSync(go, '');
        const hasActed = () => existsSync(child) && (!isOutside || /^[ZX]$/.test(stateOf(parentPid)));
        // A stopped one does nothing any more.
        for (let n = 0; n < 2_000 && !hasActed() && stateOf(parentPid) !== 'T'; n += 1) pause(5);
        if (existsSync(child)) started.push(childPid = Number(readFileSync(child, 'utf8')));
      }
      return kill(pid, signal);
    });
    const identity = [owner.pid!, currentProcessStartIdentity(owner.pid!)!, currentStrictProcessStartIdentity(owner.pid!)!] as const;
    if (parent === 'terminal hook') {
      const { session, startTicks } = readLinuxProcStat(parentPid)!;
      unfinishedHooksOf(identity[0], identity[1], [root], INSTANCE).add([
        { pid: parentPid, session, startTicks, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE}`, startedByGit: true },
      ]);
    }
    return { root, identity, childPid: () => childPid };
  }

  it('ends one that a Git hook started, also when it left the session and has no marker', async () => {
    const { root, identity, childPid } = await startOwner('hook');
    await expect(terminateServiceOwnerProcessGroup(...identity, 10_000, [root], INSTANCE)).resolves.toBe('terminated');
    expect(childPid()).toBeGreaterThan(0);
    expect(stateOf(childPid())).toMatch(/^[ZX]$/);
    expect(isServiceOwnerGroupConfirmedStopped(...identity, [root], INSTANCE)).toBe(true);
  }, 40_000);

  it('gives a hook outside the group no time to start one and end itself once the group stops', async () => {
    const { root, identity, childPid } = await startOwner('detached hook');
    await expect(terminateServiceOwnerProcessGroup(...identity, 10_000, [root], INSTANCE)).resolves.toBe('terminated');
    expect(childPid() === 0 ? 'none' : stateOf(childPid())).toMatch(/^(none|Z|X)$/);
    expect(stateOf(started[1]!)).toMatch(/^[ZX]$/);
    expect(isServiceOwnerGroupConfirmedStopped(...identity, [root], INSTANCE)).toBe(true);
  }, 40_000);

  it('ends nothing while a hook of an earlier shutdown has a terminal', async () => {
    const { root, identity, childPid } = await startOwner('terminal hook');
    await expect(terminateServiceOwnerProcessGroup(...identity, 10_000, [root], INSTANCE)).resolves.toBe('unknown');
    expect(childPid()).toBe(0);
    expect([identity[0], started[1]!].map(stateOf).join('')).toMatch(/^[RSD]{2}$/);
  }, 40_000);

  it('leaves one alone that the owner started without Git', async () => {
    const { root, identity, childPid } = await startOwner('own process');
    await expect(terminateServiceOwnerProcessGroup(...identity, 10_000, [root], INSTANCE)).resolves.toBe('terminated');
    expect(stateOf(childPid())).not.toMatch(/^[ZXT]$/);
  }, 40_000);

  it('ends the rest of the group when the owner has ended right before the group is stopped', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-stopped-group-')));
    folders.push(root);
    const pids = join(root, 'pids');
    const script = `
      const child = require('node:child_process').spawn('sleep', ['60'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + ' ' + child.pid + '\\n');
      setInterval(() => {}, 1000);
    `;
    // The shell waits for the owner, so nothing of an ended one is left.
    started.push(spawn('sh', ['-c', 'setsid "$0" -e "$1" & wait', process.execPath, script], {
      cwd: tmpdir(), env: { ...process.env, [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: INSTANCE }, detached: true, stdio: 'ignore',
    }).pid!);
    await vi.waitFor(() => expect(readFileSync(pids, 'utf8')).toMatch(/\n$/), { timeout: 10_000 });
    const [owner, child] = readFileSync(pids, 'utf8').trim().split(' ').map(Number) as [number, number];
    started.push(owner, child);
    const identity = [owner, currentProcessStartIdentity(owner)!, currentStrictProcessStartIdentity(owner)!] as const;
    const kill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -owner && signal === 'SIGSTOP' && readLinuxProcStat(owner)) {
        kill(owner, 'SIGKILL');
        for (let n = 0; n < 1_000 && readLinuxProcStat(owner); n += 1) pause(5);
      }
      return kill(pid, signal);
    });
    await expect(terminateServiceOwnerProcessGroup(...identity, 2_000, [root], INSTANCE)).resolves.toBe('terminated');
    expect(stateOf(child)).toMatch(/^[ZX]$/);
  }, 40_000);

  it('lets the owner go on when nobody can see what its hooks started', async () => {
    const { root, identity, childPid } = await startOwner('hook');
    const kill = vi.mocked(process.kill).getMockImplementation()!;
    vi.mocked(process.kill).mockImplementation((pid, signal) => {
      const sent = kill(pid, signal);
      if (pid === -identity[0] && signal === 'SIGSTOP') fault.listFails = true;
      return sent;
    });
    await expect(terminateServiceOwnerProcessGroup(...identity, 1_000, [root], INSTANCE)).resolves.toBe('unknown');
    fault.listFails = false;
    await vi.waitFor(() => expect([identity[0], started[1]!, childPid()].map(stateOf).join('')).toMatch(/^[RSD]{3}$/), { timeout: 5_000 });
  }, 40_000);
});
