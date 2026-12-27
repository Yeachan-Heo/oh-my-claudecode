import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  captureActiveGitLocks, captureOpenLocks, DARWIN_CAPTURE_BUDGET_MS, type LookupCache, signalTrackedWriters, trackedWriters,
} from '../drain-platform.js';
import { processTreePids } from '../drain-batch.js';

const revisionQueries: Array<{ timeout?: number; args?: readonly string[] }> = [];
const commonQueries: Array<{ timeout?: number; args?: readonly string[] }> = [];
let failingLookup: string | undefined;
let reportedCwd: { pid: number; cwd: string } | undefined;
let fdinfoPath: string | undefined;
let betweenFdinfoAndPin: (() => void) | undefined;
let beforeLinkSync: (() => void) | undefined;
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readlinkSync: ((path: Parameters<typeof actual.readlinkSync>[0]) =>
      reportedCwd && path === `/proc/${reportedCwd.pid}/cwd` ? reportedCwd.cwd : actual.readlinkSync(path)
    ) as typeof actual.readlinkSync,
    readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
      if (typeof path === 'string' && /\/proc\/\d+\/task\/\d+\/children$/.test(path)) {
        const error = new Error('ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      const data = (actual.readFileSync as (p: typeof path, ...r: unknown[]) => unknown)(path, ...rest);
      if (betweenFdinfoAndPin && typeof path === 'string' && path === fdinfoPath) {
        const action = betweenFdinfoAndPin;
        betweenFdinfoAndPin = undefined;
        action();
      }
      return data;
    }) as typeof actual.readFileSync,
    linkSync: ((source: Parameters<typeof actual.linkSync>[0], target: Parameters<typeof actual.linkSync>[1]) => {
      if (beforeLinkSync) {
        const action = beforeLinkSync;
        beforeLinkSync = undefined;
        action();
      }
      return actual.linkSync(source, target);
    }) as typeof actual.linkSync,
  };
});
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: ((command: string, args?: readonly string[], options?: Record<string, unknown>) => {
      if (Array.isArray(args) && args.includes('rev-parse')) {
        if (args.includes('--verify')) revisionQueries.push({ timeout: options?.timeout as number | undefined, args });
        else if (args.includes('--git-common-dir')) commonQueries.push({ timeout: options?.timeout as number | undefined, args });
        if (failingLookup && args.includes(failingLookup)) return { status: null, stdout: '', stderr: '', signal: 'SIGTERM' };
      }
      return actual.spawnSync(command, args as string[], options as never);
    }) as typeof actual.spawnSync,
  };
});

describe('Team drain Darwin platform probes', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
    fdinfoPath = undefined;
    betweenFdinfoAndPin = undefined;
    beforeLinkSync = undefined;
  });

  function scratchFixture(): { scratch: string; common: string } {
    root = mkdtempSync(join(tmpdir(), 'omc-drain-darwin-'));
    const common = join(root, 'common');
    const dir = join(root, 'worktree');
    mkdirSync(common, { recursive: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'commondir'), '../common\n');
    const scratch = join(dir, 'omc-drain-ABC123');
    mkdirSync(scratch);
    return { scratch, common };
  }

  it('bounds all Darwin ps and lsof probes by one total budget', () => {
    const { scratch } = scratchFixture();
    let clock = 1000;
    const calls: Array<{ command: string; timeout: number | undefined }> = [];
    const fakeSpawn = ((command: string, _args: string[], options: { timeout?: number }) => {
      calls.push({ command, timeout: options.timeout });
      if (command === 'ps') {
        clock += 100;
        return { status: 0, stdout: '101 10 git\n102 10 git\n103 10 git\n' };
      }
      clock += options.timeout ?? 0;
      return { status: 0, stdout: '' };
    }) as unknown as typeof spawnSync;

    captureOpenLocks(scratch, 10, {
      platform: 'darwin',
      spawnSync: fakeSpawn,
      now: () => clock,
    });

    expect(calls[0]?.command).toBe('ps');
    expect(calls[0]?.timeout).toBeLessThanOrEqual(DARWIN_CAPTURE_BUDGET_MS);
    const lsof = calls.filter(call => call.command.includes('lsof'));
    expect(lsof).toHaveLength(1);
    expect(lsof[0]?.timeout).toBeLessThanOrEqual(DARWIN_CAPTURE_BUDGET_MS - 100);
    expect(lsof[0]?.timeout).toBeGreaterThan(0);
  });

  it('still pins a writable lock reported by a bounded Darwin lsof probe', () => {
    const { scratch, common } = scratchFixture();
    const lock = join(common, 'refs/heads/probe.lock');
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, '');
    const inode = lstatSync(lock, { bigint: true }).ino;
    const fakeSpawn = ((command: string) => {
      if (command === 'ps') return { status: 0, stdout: '101 10 git\n' };
      return { status: 0, stdout: `p101\nf3\naw\ni${inode}\nn${lock}\n` };
    }) as unknown as typeof spawnSync;

    captureOpenLocks(scratch, 10, { platform: 'darwin', spawnSync: fakeSpawn, now: () => 1000 });

    expect(lstatSync(join(scratch, 'open/refs/heads/probe.lock'), { bigint: true }).ino).toBe(inode);
  });

  it.skipIf(process.platform !== 'linux')('does not pin an open lock after its path is replaced', () => {
    const { scratch, common } = scratchFixture();
    const real = realpathSync(common);
    const lock = join(real, 'refs/heads/probe.lock');
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, 'owned');
    const fd = openSync(lock, 'w');
    try {
      const stat = readFileSync('/proc/self/stat', 'utf8');
      const pgid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
      const replacement = join(root!, 'replacement');
      writeFileSync(replacement, 'replacement');
      fdinfoPath = `/proc/${process.pid}/fdinfo/${fd}`;
      betweenFdinfoAndPin = () => {
        renameSync(replacement, lock);
      };
      captureOpenLocks(scratch, pgid);
      expect(existsSync(join(scratch, 'open/refs/heads/probe.lock'))).toBe(false);
      expect(readFileSync(lock, 'utf8')).toBe('replacement');
    } finally {
      closeSync(fd);
    }
  });

  it('tracks reservation-marked Darwin writers in separate process groups', () => {
    const { scratch } = scratchFixture();
    const marker = `OMC_DRAIN_RESERVATION=${scratch}`;
    const ps = [
      `101 10 S    git -C repo commit --all ${marker} PATH=/usr/bin`,
      `102 10 Z    sh -c sleep ${marker}`,
      `103 11 S    git update-ref refs/heads/x HEAD ${marker}`,
      `104 12 S    sleep 60 OMC_DRAIN_RESERVATION=${scratch}-suffix`,
      `105 13 S    git update-ref refs/heads/y HEAD OMC_DRAIN_RESERVATION=/tmp/other`,
    ].join('\n');
    const fakeSpawn = (() => ({ status: 0, stdout: ps })) as unknown as typeof spawnSync;

    const writers = trackedWriters(scratch, undefined, { platform: 'darwin', spawnSync: fakeSpawn });
    expect(writers.map(writer => writer.pid)).toEqual([101, 103]);

    const killed: Array<[number, NodeJS.Signals]> = [];
    signalTrackedWriters(scratch, 'SIGTERM', 10, {
      platform: 'darwin',
      spawnSync: fakeSpawn,
      kill: (pid, signal) => killed.push([pid, signal]),
    });
    expect(killed).toEqual([[103, 'SIGTERM']]);
  });

  function activeFixture() {
    root = mkdtempSync(join(tmpdir(), 'omc-drain-active-'));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-q', '--allow-empty', '-m', 'x');
    const sha = git('rev-parse', 'HEAD');
    const common = join(repo, '.git');
    const dir = join(root, 'gitdir');
    mkdirSync(dir);
    writeFileSync(join(dir, 'commondir'), '../repo/.git\n');
    const scratch = join(dir, 'omc-drain-ACTIVE');
    mkdirSync(scratch);
    return {
      repo, common, scratch, sha,
      start: (args: string[], hooksPath = '/nonexistent-hooks') => {
        const child = spawn('git', [
          '-c', `core.hooksPath=${hooksPath}`, '-c', 'core.filesRefLockTimeout=4000', ...args,
        ], { cwd: repo, stdio: 'ignore', detached: true });
        const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
        return { child, closed };
      },
    };
  }

  function stopChild(child: { pid?: number } | undefined) {
    if (!child?.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  }

  function commitForHead(repo: string, base: string): string {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-q', '--allow-empty', '-m', 'head target');
    const sha = git('rev-parse', 'HEAD');
    git('reset', '-q', '--hard', base);
    return sha;
  }

  it.skipIf(process.platform !== 'linux')('keeps a foreign empty loose-ref lock for an active delete writer', async () => {
    const { repo, common, scratch, start } = activeFixture();
    execFileSync('git', ['update-ref', 'refs/heads/gone', 'HEAD'], { cwd: repo });
    const lock = join(common, 'refs/heads/gone.lock');
    writeFileSync(lock, '');
    const { child, closed } = start(['update-ref', '-d', 'refs/heads/gone']);
    try {
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(child.exitCode).toBeNull();
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, child.pid);
      expect(existsSync(join(scratch, 'refs/heads/gone.lock'))).toBe(false);
      expect(readFileSync(lock, 'utf8')).toBe('');
      expect(budget.pins).toBe(0);
    } finally {
      stopChild(child);
      await closed;
    }
  });

  it.skipIf(process.platform !== 'linux')('pins the lock of a marked writer that is no descendant of the root', async () => {
    const { repo, common, scratch, sha, start } = activeFixture();
    const hooks = join(root!, 'orphan-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; sleep 60; fi\n', { mode: 0o755 });
    const main = spawn('sleep', ['60'], { stdio: 'ignore', detached: true });
    const mainClosed = new Promise<void>(resolve => main.once('close', () => resolve()));
    vi.stubEnv('OMC_DRAIN_RESERVATION', scratch);
    const orphan = start(['-C', repo, 'update-ref', 'refs/heads/target', sha], hooks);
    vi.unstubAllEnvs();
    try {
      await vi.waitFor(() => expect(existsSync(join(hooks, 'reference-transaction.ready'))).toBe(true),
        { timeout: 5000, interval: 10 });
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, main.pid);
      expect(budget.pins).toBe(1);
      expect(lstatSync(join(scratch, 'refs/heads/target.lock'), { bigint: true }).ino)
        .toBe(lstatSync(join(common, 'refs/heads/target.lock'), { bigint: true }).ino);
    } finally {
      stopChild(main);
      stopChild(orphan.child);
      await Promise.all([mainClosed, orphan.closed]);
    }
  });

  it.skipIf(process.platform !== 'linux')('keeps a foreign lock with the same OID while an active writer waits', async () => {
    const { repo, common, scratch, sha, start } = activeFixture();
    const hooks = join(root!, 'active-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; sleep 60; fi\n', { mode: 0o755 });
    const foreign = start(['update-ref', 'refs/heads/target', sha], hooks);
    const lock = join(common, 'refs/heads/target.lock');
    const ours = start(['update-ref', 'refs/heads/target', sha]);
    try {
      await vi.waitFor(() => {
        expect(existsSync(join(hooks, 'reference-transaction.ready'))).toBe(true);
        expect(existsSync(lock)).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const inode = lstatSync(lock, { bigint: true }).ino;
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, ours.child.pid);
      expect(budget.pins).toBe(0);
      expect(existsSync(join(scratch, 'refs/heads/target.lock'))).toBe(false);
      expect(lstatSync(lock, { bigint: true }).ino).toBe(inode);
    } finally {
      stopChild(foreign.child);
      stopChild(ours.child);
      await Promise.all([foreign.closed, ours.closed]);
    }
  });

  it.skipIf(process.platform !== 'linux')('keeps a same-OID local lock for a writer in another repository', async () => {
    const { repo, common, scratch, sha } = activeFixture();
    const other = join(dirname(repo), 'other-repo');
    execFileSync('git', ['clone', '-q', repo, other], { stdio: 'ignore' });
    const localHooks = join(dirname(repo), 'local-hooks');
    const foreignHooks = join(dirname(repo), 'foreign-hooks');
    mkdirSync(localHooks);
    mkdirSync(foreignHooks);
    const transaction = '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; sleep 60; fi\n';
    writeFileSync(join(localHooks, 'reference-transaction'), transaction, { mode: 0o755 });
    writeFileSync(join(foreignHooks, 'reference-transaction'), transaction, { mode: 0o755 });
    const local = spawn('git', ['-c', `core.hooksPath=${localHooks}`, 'update-ref', 'refs/heads/target', sha], {
      cwd: repo, stdio: 'ignore', detached: true,
    });
    const localClosed = new Promise<void>(resolve => local.once('close', () => resolve()));
    const foreign = spawn('git', [
      '-C', other, '-c', `core.hooksPath=${foreignHooks}`, 'update-ref', 'refs/heads/target', sha,
    ], { cwd: repo, stdio: 'ignore', detached: true });
    const foreignClosed = new Promise<void>(resolve => foreign.once('close', () => resolve()));
    try {
      const localLock = join(common, 'refs/heads/target.lock');
      const foreignLock = join(other, '.git/refs/heads/target.lock');
      await vi.waitFor(() => {
        expect(existsSync(join(localHooks, 'reference-transaction.ready'))).toBe(true);
        expect(existsSync(join(foreignHooks, 'reference-transaction.ready'))).toBe(true);
        expect(existsSync(localLock)).toBe(true);
        expect(existsSync(foreignLock)).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const inode = lstatSync(localLock, { bigint: true }).ino;
      expect(readFileSync(localLock, 'utf8')).toBe(`${sha}\n`);
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, foreign.pid);
      expect(budget.pins).toBe(0);
      expect(existsSync(join(scratch, 'refs/heads/target.lock'))).toBe(false);
      expect(lstatSync(localLock, { bigint: true }).ino).toBe(inode);
      expect(local.exitCode).toBeNull();
    } finally {
      stopChild(local);
      stopChild(foreign);
      await Promise.all([localClosed, foreignClosed]);
    }
  });

  it.skipIf(process.platform !== 'linux')('falls back to a PPID scan when task children is unavailable', async () => {
    root = mkdtempSync(join(tmpdir(), 'omc-drain-tree-'));
    const pidFile = join(root, 'grandchild.pid');
    const shell = spawn('sh', ['-c', 'sleep 30 & echo $! > "$1"; wait', 'sh', pidFile], {
      stdio: 'ignore', detached: true,
    });
    const closed = new Promise<void>(resolve => shell.once('close', () => resolve()));
    try {
      await vi.waitFor(() => {
        expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '').toBe(true);
      }, { timeout: 5000, interval: 10 });
      const grandchild = Number(readFileSync(pidFile, 'utf8').trim());
      const pids = processTreePids(shell.pid!);
      expect(pids).toContain(shell.pid);
      expect(pids).toContain(grandchild);
    } finally {
      stopChild(shell);
      await closed;
    }
  });

  it.skipIf(process.platform !== 'linux').each([
    ['repository', '--git-common-dir', commonQueries],
    ['revision', '--verify', revisionQueries],
  ] as const)('retries a failed %s lookup after a delay', async (_kind, flag, queries) => {
    const { common, scratch, sha, start } = activeFixture();
    const hooks = join(root!, 'retry-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then kill -STOP "$PPID"; sleep 60; fi\n', { mode: 0o755 });
    const writer = start(['update-ref', 'refs/heads/probe', 'HEAD'], hooks);
    try {
      const lock = join(common, 'refs/heads/probe.lock');
      await vi.waitFor(() => {
        expect(existsSync(lock)).toBe(true);
        expect(readFileSync(lock, 'utf8')).toBe(`${sha}\n`);
      }, { timeout: 5000, interval: 10 });
      const cache: LookupCache = new Map();
      const budget = { pins: 0, exhausted: false };
      const capture = () =>
        captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, writer.child.pid, cache);
      queries.length = 0;
      let now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        failingLookup = flag;
        capture();
        capture();
        expect(queries).toHaveLength(1);
        expect(budget.pins).toBe(0);
        failingLookup = undefined;
        now += 100;
        await vi.waitFor(() => { capture(); expect(budget.pins).toBe(1); }, { timeout: 5000, interval: 10 });
      } finally {
        failingLookup = undefined;
        clock.mockRestore();
      }
      expect(queries).toHaveLength(2);
      expect(existsSync(join(scratch, 'refs/heads/probe.lock'))).toBe(true);
    } finally {
      stopChild(writer.child);
      await writer.closed;
    }
  });

  it.skipIf(process.platform !== 'linux')('rotates a stale ref pin after a writer reacquires the same ref', async () => {
    const { repo, common, scratch, sha, start } = activeFixture();
    const hooks = join(root!, 'rotate-hooks');
    mkdirSync(hooks);
    const ready = join(hooks, 'ready');
    const go = join(hooks, 'go');
    writeFileSync(join(hooks, 'reference-transaction'), `#!/bin/sh
if [ "$1" = prepared ]; then
  touch '${ready}'
  while [ ! -e '${go}' ]; do sleep 0.05; done
  rm -f '${go}' '${ready}'
fi
`, { mode: 0o755 });
    const lock = join(common, 'refs/heads/target.lock');
    const pin = join(scratch, 'refs/heads/target.lock');
    const budget = { pins: 0, exhausted: false };
    const first = start(['-C', repo, 'update-ref', 'refs/heads/target', sha], hooks);
    let second: ReturnType<typeof start> | undefined;
    try {
      await vi.waitFor(() => {
        expect(existsSync(ready)).toBe(true);
        expect(existsSync(lock)).toBe(true);
        expect(readFileSync(lock, 'utf8')).toBe(`${sha}\n`);
      }, { timeout: 5000, interval: 10 });
      const firstInode = lstatSync(lock, { bigint: true }).ino;
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, first.child.pid);
      expect(budget.pins).toBe(1);
      expect(lstatSync(pin, { bigint: true }).ino).toBe(firstInode);

      writeFileSync(go, '');
      await first.closed;
      expect(first.child.exitCode).toBe(0);
      await vi.waitFor(() => expect(existsSync(lock)).toBe(false), { timeout: 5000, interval: 10 });
      execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-q', '--allow-empty', '-m', 'y'], { cwd: repo });
      const nextSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

      second = start(['-C', repo, 'update-ref', 'refs/heads/target', nextSha], hooks);
      await vi.waitFor(() => {
        expect(existsSync(ready)).toBe(true);
        expect(existsSync(lock)).toBe(true);
        expect(readFileSync(lock, 'utf8')).toBe(`${nextSha}\n`);
      }, { timeout: 5000, interval: 10 });
      const secondInode = lstatSync(lock, { bigint: true }).ino;
      expect(secondInode).not.toBe(firstInode);
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, second.child.pid);
      expect(budget.pins).toBe(2);
      expect(lstatSync(pin, { bigint: true }).ino).toBe(secondInode);
    } finally {
      stopChild(first.child);
      if (second) stopChild(second.child);
      await first.closed;
      if (second) await second.closed;
    }
  });

  it.skipIf(process.platform !== 'linux')('does not accept a replacement inode when pinning an active writer lock', async () => {
    const { repo, common, scratch, sha, start } = activeFixture();
    const hooks = join(root!, 'replace-hooks');
    mkdirSync(hooks);
    const ready = join(hooks, 'reference-transaction.ready');
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; sleep 60; fi\n', { mode: 0o755 });
    const lock = join(common, 'refs/heads/target.lock');
    const pin = join(scratch, 'refs/heads/target.lock');
    const budget = { pins: 0, exhausted: false };
    const writer = start(['update-ref', 'refs/heads/target', sha], hooks);
    try {
      await vi.waitFor(() => {
        expect(existsSync(ready)).toBe(true);
        expect(existsSync(lock)).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const replacement = join(root!, 'replacement');
      writeFileSync(replacement, 'replacement');
      beforeLinkSync = () => {
        renameSync(replacement, lock);
      };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, writer.child.pid);
      expect(budget.pins).toBe(0);
      expect(existsSync(pin)).toBe(false);
      expect(readFileSync(lock, 'utf8')).toBe('replacement');
    } finally {
      stopChild(writer.child);
      await writer.closed;
    }
  });

  it.skipIf(process.platform !== 'linux')('does not claim a closed lock while the writer blocks in committed', async () => {
    const { repo, common, scratch, start } = activeFixture();
    execFileSync('git', ['update-ref', 'refs/heads/gone', 'HEAD'], { cwd: repo });
    const hooks = join(root!, 'committed-hooks');
    mkdirSync(hooks);
    const ready = join(hooks, 'reference-transaction.ready');
    writeFileSync(join(hooks, 'reference-transaction'), [
      '#!/bin/sh',
      'if [ "$1" = committed ]; then',
      '  cat >/dev/null',
      '  touch "$0.ready"',
      '  sleep 60',
      'fi',
      'exit 0',
    ].join('\n') + '\n', { mode: 0o755 });
    const writer = start(['update-ref', '-d', 'refs/heads/gone'], hooks);
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000, interval: 10 });
      const lock = join(common, 'refs/heads/gone.lock');
      expect(existsSync(lock)).toBe(false);
      // A later deletion writer now holds the same ref's empty lock.
      writeFileSync(lock, '');
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, writer.child.pid);
      expect(budget.pins).toBe(0);
      expect(existsSync(join(scratch, 'refs/heads/gone.lock'))).toBe(false);
      expect(existsSync(lock)).toBe(true);
    } finally {
      stopChild(writer.child);
      await writer.closed;
    }
  }, 10000);

  it.skipIf(process.platform !== 'linux')('looks up the repository again after a child applies -C', async () => {
    const { repo, common, scratch, sha, start } = activeFixture();
    const other = join(dirname(repo), 'other-repo');
    execFileSync('git', ['clone', '-q', repo, other], { stdio: 'ignore' });
    const hooks = join(root!, 'moved-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; sleep 60; fi\n', { mode: 0o755 });
    const foreign = start(['-C', other, 'update-ref', 'refs/heads/target', sha], hooks);
    try {
      await vi.waitFor(() => expect(existsSync(join(hooks, 'reference-transaction.ready'))).toBe(true),
        { timeout: 5000, interval: 10 });
      const cache: LookupCache = new Map();
      const budget = { pins: 0, exhausted: false };
      const capture = () =>
        captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, foreign.child.pid, cache);
      commonQueries.length = 0;
      reportedCwd = { pid: foreign.child.pid!, cwd: repo };
      capture();
      expect(commonQueries).toHaveLength(1);
      reportedCwd = undefined;
      const lock = join(common, 'refs/heads/target.lock');
      mkdirSync(dirname(lock), { recursive: true });
      writeFileSync(lock, `${sha}\n`);
      capture();
      expect(budget.pins).toBe(0);
      expect(existsSync(join(scratch, 'refs/heads/target.lock'))).toBe(false);
      expect(commonQueries).toHaveLength(2);
    } finally {
      reportedCwd = undefined;
      stopChild(foreign.child);
      await foreign.closed;
    }
  });

  it.skipIf(process.platform !== 'linux')('replays relative -C from the child already-resolved cwd', async () => {
    const { repo, common, scratch, sha, start } = activeFixture();
    mkdirSync(join(repo, 'linked', 'worker'), { recursive: true });
    const hooks = join(root!, 'relative-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then kill -STOP "$PPID"; sleep 60; fi\n', { mode: 0o755 });
    const writer = start(['-C', 'linked/worker', 'update-ref', 'refs/heads/probe', 'HEAD'], hooks);
    try {
      const lock = join(common, 'refs/heads/probe.lock');
      await vi.waitFor(() => {
        expect(existsSync(lock)).toBe(true);
        expect(readFileSync(lock, 'utf8')).toBe(`${sha}\n`);
      }, { timeout: 5000, interval: 10 });
      commonQueries.length = 0;
      revisionQueries.length = 0;
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, writer.child.pid);
      expect(commonQueries).toHaveLength(1);
      expect(revisionQueries).toHaveLength(1);
      expect(commonQueries[0]?.args).not.toContain('-C');
      expect(revisionQueries[0]?.args).not.toContain('-C');
      expect(budget.pins).toBe(1);
      expect(lstatSync(join(scratch, 'refs/heads/probe.lock'), { bigint: true }).ino)
        .toBe(lstatSync(lock, { bigint: true }).ino);
    } finally {
      stopChild(writer.child);
      await writer.closed;
    }
  });

  it.skipIf(process.platform !== 'linux')('resolves an active writer revision once and bounds the lookup', async () => {
    const { repo, common, scratch, sha, start } = activeFixture();
    const hooks = join(root!, 'revision-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then kill -STOP "$PPID"; sleep 60; fi\n', { mode: 0o755 });
    const first = start(['update-ref', 'refs/heads/probe', 'HEAD'], hooks);
    const second = start(['update-ref', 'refs/heads/probe2', 'HEAD'], hooks);
    try {
      await vi.waitFor(() => {
        expect(existsSync(join(common, 'refs/heads/probe.lock'))).toBe(true);
        expect(existsSync(join(common, 'refs/heads/probe2.lock'))).toBe(true);
        expect(readFileSync(join(common, 'refs/heads/probe.lock'), 'utf8')).toBe(`${sha}\n`);
      }, { timeout: 5000, interval: 10 });
      expect(first.child.exitCode).toBeNull();
      expect(second.child.exitCode).toBeNull();
      revisionQueries.length = 0;
      commonQueries.length = 0;
      const cache: LookupCache = new Map();
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, first.child.pid, cache);
      expect(budget.pins).toBe(1);
      expect(revisionQueries).toHaveLength(1);
      expect(commonQueries).toHaveLength(1);
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, first.child.pid, cache);
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, first.child.pid, cache);
      expect(revisionQueries).toHaveLength(1);
      expect(commonQueries).toHaveLength(1);

      revisionQueries.length = 0;
      commonQueries.length = 0;
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 300, budget, second.child.pid);
      expect(revisionQueries).toHaveLength(1);
      expect(commonQueries).toHaveLength(1);
      expect(revisionQueries[0]?.timeout).toBeDefined();
      expect(revisionQueries[0]!.timeout!).toBeLessThan(500);
      expect(revisionQueries[0]!.timeout!).toBeLessThanOrEqual(300);
      expect(commonQueries[0]!.timeout).toBeLessThanOrEqual(300);
    } finally {
      stopChild(first.child);
      stopChild(second.child);
      await Promise.all([first.closed, second.closed]);
    }
  });

  it.skipIf(process.platform !== 'linux')('pins a detached HEAD lock without a branch lock', async () => {
    const { repo, common, scratch, sha, start } = activeFixture();
    const newSha = commitForHead(repo, sha);
    execFileSync('git', ['checkout', '-q', '--detach', sha], { cwd: repo });
    const hooks = join(root!, 'detached-head-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; kill -STOP "$PPID"; sleep 60; fi\n', { mode: 0o755 });
    const writer = start(['update-ref', 'HEAD', newSha], hooks);
    try {
      await vi.waitFor(() => {
        expect(existsSync(join(common, 'HEAD.lock'))).toBe(true);
        expect(readFileSync(join(common, 'HEAD.lock'), 'utf8')).toBe(`${newSha}\n`);
      }, { timeout: 5000, interval: 10 });
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, writer.child.pid);
      expect(budget.pins).toBe(1);
      expect(lstatSync(join(scratch, 'common-HEAD-pin'), { bigint: true }).ino)
        .toBe(lstatSync(join(common, 'HEAD.lock'), { bigint: true }).ino);
      expect(existsSync(join(scratch, 'leader-pin'))).toBe(false);
      expect(existsSync(join(scratch, 'refs/heads/main.lock'))).toBe(false);
    } finally {
      stopChild(writer.child);
      await writer.closed;
    }
  });

  it.skipIf(process.platform !== 'linux')('pins every lock in a symbolic HEAD chain', async () => {
    const { repo, common, sha, start, scratch } = activeFixture();
    const newSha = commitForHead(repo, sha);
    execFileSync('git', ['symbolic-ref', 'refs/heads/alias', 'refs/heads/main'], { cwd: repo });
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/alias'], { cwd: repo });
    const hooks = join(root!, 'chain-head-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; kill -STOP "$PPID"; sleep 60; fi\n', { mode: 0o755 });
    const writer = start(['update-ref', 'HEAD', newSha], hooks);
    try {
      await vi.waitFor(() => {
        expect(existsSync(join(common, 'HEAD.lock'))).toBe(true);
        expect(existsSync(join(common, 'refs/heads/alias.lock'))).toBe(true);
        expect(readFileSync(join(common, 'refs/heads/main.lock'), 'utf8')).toBe(`${newSha}\n`);
      }, { timeout: 5000, interval: 10 });
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, writer.child.pid);
      expect(budget.pins).toBe(3);
      expect(lstatSync(join(scratch, 'common-HEAD-pin'), { bigint: true }).ino)
        .toBe(lstatSync(join(common, 'HEAD.lock'), { bigint: true }).ino);
      expect(lstatSync(join(scratch, 'refs/heads/alias.lock'), { bigint: true }).ino)
        .toBe(lstatSync(join(common, 'refs/heads/alias.lock'), { bigint: true }).ino);
      expect(lstatSync(join(scratch, 'leader-pin'), { bigint: true }).ino)
        .toBe(lstatSync(join(common, 'refs/heads/main.lock'), { bigint: true }).ino);
    } finally {
      stopChild(writer.child);
      await writer.closed;
    }
  });

  it.skipIf(process.platform !== 'linux')('keeps a foreign empty HEAD.lock while a stopped HEAD writer still waits for it', async () => {
    const { repo, common, scratch, sha, start } = activeFixture();
    const newSha = commitForHead(repo, sha);
    const lock = join(common, 'HEAD.lock');
    writeFileSync(lock, '');
    const writer = start(['update-ref', 'HEAD', newSha]);
    try {
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(writer.child.exitCode).toBeNull();
      process.kill(writer.child.pid!, 'SIGSTOP');
      await vi.waitFor(() => expect(readFileSync(`/proc/${writer.child.pid}/stat`, 'utf8')).toMatch(/\) T /),
        { timeout: 5000, interval: 10 });
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, writer.child.pid);
      expect(budget.pins).toBe(0);
      expect(existsSync(join(scratch, 'common-HEAD-pin'))).toBe(false);
      expect(existsSync(lock)).toBe(true);
    } finally {
      stopChild(writer.child);
      await writer.closed;
    }
  });

  it.skipIf(process.platform !== 'linux').each(['text', 'nul'])('applies option no-deref to the next ref only (%s)', async (format) => {
    const { repo, common, scratch, sha } = activeFixture();
    const newSha = commitForHead(repo, sha);
    const hooks = join(root!, 'option-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; sleep 60; fi\n', { mode: 0o755 });
    const input = join(root!, 'option.batch');
    writeFileSync(input, format === 'nul'
      ? `option no-deref\0update refs/heads/other\0${newSha}\0\0update HEAD\0${newSha}\0\0`
      : `option no-deref\nupdate refs/heads/other ${newSha}\nupdate HEAD ${newSha}\n`);
    const fd = openSync(input, 'r');
    const child = spawn('git', [
      '-c', `core.hooksPath=${hooks}`, 'update-ref', '--stdin', ...(format === 'nul' ? ['-z'] : []),
    ], { cwd: repo, detached: true, stdio: [fd, 'ignore', 'ignore'] });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    try {
      await vi.waitFor(() => expect(existsSync(join(hooks, 'reference-transaction.ready'))).toBe(true),
        { timeout: 5000, interval: 10 });
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, child.pid);
      for (const [pin, lock] of [
        ['common-HEAD-pin', 'HEAD.lock'], ['leader-pin', 'refs/heads/main.lock'], ['refs/heads/other.lock', 'refs/heads/other.lock'],
      ]) {
        expect(lstatSync(join(scratch, pin), { bigint: true }).ino).toBe(lstatSync(join(common, lock), { bigint: true }).ino);
      }
    } finally {
      stopChild(child);
      await closed;
      closeSync(fd);
    }
  });

  it.skipIf(process.platform !== 'linux')('pins only our linked HEAD and keeps a foreign HEAD.lock', async () => {
    const { repo, common, scratch, sha } = activeFixture();
    const linked = join(root!, 'linked-head');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'linked-head-branch', linked, sha], { cwd: repo });
    const newSha = commitForHead(repo, sha);
    const foreignHooks = join(root!, 'foreign-head-hooks');
    const ourHooks = join(root!, 'our-head-hooks');
    mkdirSync(foreignHooks);
    mkdirSync(ourHooks);
    const transaction = '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; sleep 60; fi\n';
    writeFileSync(join(foreignHooks, 'reference-transaction'), transaction, { mode: 0o755 });
    writeFileSync(join(ourHooks, 'reference-transaction'), transaction, { mode: 0o755 });
    const env = { ...process.env };
    delete env.OMC_DRAIN_RESERVATION;
    const spawnWriter = (cwd: string, hooks: string) => {
      const child = spawn('git', [
        '-c', `core.hooksPath=${hooks}`, '-c', 'core.filesRefLockTimeout=10000', 'update-ref', 'HEAD', newSha,
      ], { cwd, stdio: 'ignore', detached: true, env });
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
      return { child, closed };
    };
    const foreign = spawnWriter(repo, foreignHooks);
    const ours = spawnWriter(linked, ourHooks);
    try {
      await vi.waitFor(() => {
        expect(existsSync(join(foreignHooks, 'reference-transaction.ready'))).toBe(true);
        expect(existsSync(join(ourHooks, 'reference-transaction.ready'))).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const foreignHead = join(common, 'HEAD.lock');
      const foreignBranch = join(common, 'refs/heads/main.lock');
      const linkedDir = join(common, 'worktrees', 'linked-head');
      const ourHead = join(linkedDir, 'HEAD.lock');
      const ourBranch = join(common, 'refs/heads/linked-head-branch.lock');
      await vi.waitFor(() => {
        expect(existsSync(foreignHead)).toBe(true);
        expect(existsSync(foreignBranch)).toBe(true);
        expect(existsSync(ourHead)).toBe(true);
        expect(existsSync(ourBranch)).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const foreignHeadInode = lstatSync(foreignHead, { bigint: true }).ino;
      const foreignBranchInode = lstatSync(foreignBranch, { bigint: true }).ino;
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, ours.child.pid);
      expect(budget.pins).toBe(2);
      expect(lstatSync(join(scratch, 'worktrees/linked-head/HEAD-pin'), { bigint: true }).ino)
        .toBe(lstatSync(ourHead, { bigint: true }).ino);
      expect(lstatSync(join(scratch, 'refs/heads/linked-head-branch.lock'), { bigint: true }).ino)
        .toBe(lstatSync(ourBranch, { bigint: true }).ino);
      expect(existsSync(join(scratch, 'common-HEAD-pin'))).toBe(false);
      expect(existsSync(join(scratch, 'leader-pin'))).toBe(false);
      expect(lstatSync(foreignHead, { bigint: true }).ino).toBe(foreignHeadInode);
      expect(lstatSync(foreignBranch, { bigint: true }).ino).toBe(foreignBranchInode);
    } finally {
      stopChild(foreign.child);
      stopChild(ours.child);
      await Promise.all([foreign.closed, ours.closed]);
    }
  });

  it.skipIf(process.platform !== 'linux')('resolves native symlink HEAD refs in a linked worktree', async () => {
    const { repo, common, scratch, sha } = activeFixture();
    const newSha = commitForHead(repo, sha);
    execFileSync('git', ['config', 'core.preferSymlinkRefs', 'true'], { cwd: repo });
    execFileSync('git', ['branch', 'leader'], { cwd: repo });
    execFileSync('git', ['symbolic-ref', 'refs/heads/alias', 'refs/heads/leader'], { cwd: repo });
    const linked = join(root!, 'native-linked-head');
    execFileSync('git', ['worktree', 'add', '-q', linked, 'leader'], { cwd: repo });
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/alias'], { cwd: linked });
    const linkedDir = join(common, 'worktrees', 'native-linked-head');
    expect(lstatSync(join(linkedDir, 'HEAD')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(linkedDir, 'HEAD'))).toBe('refs/heads/alias');
    expect(lstatSync(join(common, 'refs/heads/alias')).isSymbolicLink()).toBe(true);
    const hooks = join(root!, 'native-head-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = prepared ]; then touch "$0.ready"; sleep 60; fi\n', { mode: 0o755 });
    const writer = spawn('git', [
      '-c', `core.hooksPath=${hooks}`, '-c', 'core.filesRefLockTimeout=10000', 'update-ref', 'HEAD', newSha,
    ], { cwd: linked, stdio: 'ignore', detached: true });
    const closed = new Promise<void>(resolve => writer.once('close', () => resolve()));
    try {
      const headLock = join(linkedDir, 'HEAD.lock');
      const aliasLock = join(common, 'refs/heads/alias.lock');
      const leaderLock = join(common, 'refs/heads/leader.lock');
      await vi.waitFor(() => {
        expect(existsSync(join(hooks, 'reference-transaction.ready'))).toBe(true);
        expect(existsSync(headLock)).toBe(true);
        expect(existsSync(aliasLock)).toBe(true);
        expect(existsSync(leaderLock)).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const budget = { pins: 0, exhausted: false };
      captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 5000, budget, writer.pid);
      expect(budget.pins).toBe(3);
      expect(lstatSync(join(scratch, 'worktrees/native-linked-head/HEAD-pin'), { bigint: true }).ino)
        .toBe(lstatSync(headLock, { bigint: true }).ino);
      expect(lstatSync(join(scratch, 'refs/heads/alias.lock'), { bigint: true }).ino)
        .toBe(lstatSync(aliasLock, { bigint: true }).ino);
      expect(lstatSync(join(scratch, 'refs/heads/leader.lock'), { bigint: true }).ino)
        .toBe(lstatSync(leaderLock, { bigint: true }).ino);
    } finally {
      stopChild(writer);
      await closed;
    }
  }, 10000);

  it.skipIf(process.platform !== 'linux')('bounds stdin batch parsing by the capture deadline', async () => {
    const { repo, common, scratch, sha } = activeFixture();
    mkdirSync(join(common, 'refs/heads'), { recursive: true });
    writeFileSync(join(common, 'refs/heads/blocked.lock'), 'foreign\n');
    const inputFile = join(root!, 'large-head-stdin.batch');
    const lines = [`update refs/heads/blocked ${sha}`];
    for (let index = 1; index < 400000; index++) lines.push(`update refs/heads/stdin-large/${index} ${sha}`);
    writeFileSync(inputFile, lines.join('\n') + '\n');
    const inputFd = openSync(inputFile, 'r');
    const child = spawn('git', [
      '-c', `core.hooksPath=${join(root!, 'missing-head-hooks')}`,
      '-c', 'core.filesRefLockTimeout=10000', 'update-ref', '--stdin',
    ], { cwd: repo, detached: true, stdio: [inputFd, 'ignore', 'ignore'] });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    try {
      await vi.waitFor(() => expect(existsSync(`/proc/${child.pid}/fd/0`)).toBe(true),
        { timeout: 5000, interval: 10 });
      expect(child.exitCode).toBeNull();
      const budget = { pins: 0, exhausted: false };
      const started = Date.now();
      captureActiveGitLocks(scratch, 'refs/heads/main', started + 150, budget, child.pid);
      expect(Date.now() - started).toBeLessThan(400);
      expect(budget.pins).toBe(0);
      expect(existsSync(join(scratch, 'refs/heads/blocked.lock'))).toBe(false);
      expect(child.exitCode).toBeNull();
    } finally {
      stopChild(child);
      await closed;
      closeSync(inputFd);
    }
  });
});
