import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { processCwds } from '../process-cwd.js';

/** A fake /proc (Linux) and a fake lsof run (macOS): the outcome must not depend on the processes of this machine. */
const fake = vi.hoisted(() => ({
  proc: null as null | Record<string, { uid: number; cwd?: string; code?: string }>,
  lsof: null as null | (() => string),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const fakeError = (code: string): Error => Object.assign(new Error(code), { code });
  return {
    ...actual,
    readdirSync: (path: string) => (fake.proc !== null && path === '/proc' ? Object.keys(fake.proc) : actual.readdirSync(path)),
    readlinkSync: (path: string) => {
      const match = /^\/proc\/(\d+)\/cwd$/.exec(path);
      if (fake.proc === null || match === null) return actual.readlinkSync(path);
      const proc = fake.proc[match[1]];
      if (proc === undefined) throw fakeError('ENOENT');
      if (proc.code !== undefined) throw fakeError(proc.code);
      return proc.cwd ?? '';
    },
    statSync: (path: string) => {
      const match = /^\/proc\/(\d+)$/.exec(path);
      if (fake.proc === null || match === null) return actual.statSync(path);
      const proc = fake.proc[match[1]];
      if (proc === undefined) throw fakeError('ENOENT');
      return { uid: proc.uid } as Stats;
    },
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof actual.execFileSync>) =>
      fake.lsof === null ? actual.execFileSync(...args) : fake.lsof()) as typeof actual.execFileSync,
  };
});

const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  fake.proc = null;
  fake.lsof = null;
});

/** Starts a long-lived child process whose working directory is a fresh temporary directory. */
function sleepInTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-process-cwd-')));
  dirs.push(dir);
  children.push(spawn('sleep', ['60'], { cwd: dir, stdio: 'ignore' }));
  return dir;
}

/** Runs `run` as if on `platform`; the real platform is restored afterwards. */
function onPlatform(platform: NodeJS.Platform, run: () => void): void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    run();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

describe('processCwds', () => {
  it.skipIf(process.platform !== 'linux')('lists the working directory of a running process on Linux', () => {
    const dir = sleepInTempDir();

    expect(processCwds().cwds).toContain(dir);
  });

  it.skipIf(process.platform !== 'linux')('reports a removed working directory under its original path', () => {
    const dir = sleepInTempDir();
    rmSync(dir, { recursive: true, force: true });

    expect(processCwds().cwds).toContain(dir);
  });

  it.skipIf(process.platform !== 'darwin')('lists the working directory of a running process on macOS', () => {
    const dir = sleepInTempDir();

    expect(processCwds().cwds).toContain(dir);
  });

  it('is incomplete on a platform where working directories are not listed', () => {
    onPlatform('win32', () => {
      expect(processCwds()).toEqual({ cwds: [], complete: false });
    });
  });

  it.skipIf(process.platform === 'win32')('keeps the readable directories and is incomplete when a process of this user cannot be read', () => {
    const me = process.getuid?.() ?? 0;
    fake.proc = {
      100: { uid: me, cwd: '/work/a' },
      101: { uid: me, code: 'EACCES' },
      102: { uid: me, cwd: '/work/b' },
    };
    onPlatform('linux', () => {
      expect(processCwds()).toEqual({ cwds: ['/work/a', '/work/b'], complete: false });
    });
  });

  it.skipIf(process.platform === 'win32')('stays complete when a process of another user cannot be read', () => {
    const me = process.getuid?.() ?? 0;
    fake.proc = {
      100: { uid: me, cwd: '/work/a' },
      101: { uid: me + 1, code: 'EPERM' },
    };
    onPlatform('linux', () => {
      expect(processCwds()).toEqual({ cwds: ['/work/a'], complete: true });
    });
  });

  it.skipIf(process.platform === 'win32')('stays complete when a process exits while it is being read', () => {
    const me = process.getuid?.() ?? 0;
    fake.proc = {
      100: { uid: me, cwd: '/work/a' },
      101: { uid: me, code: 'ENOENT' },
    };
    onPlatform('linux', () => {
      expect(processCwds()).toEqual({ cwds: ['/work/a'], complete: true });
    });
  });

  it.skipIf(process.platform === 'win32')('is incomplete when lsof prints nothing on macOS', () => {
    fake.lsof = () => '';
    onPlatform('darwin', () => {
      expect(processCwds()).toEqual({ cwds: [], complete: false });
    });
  });

  it.skipIf(process.platform === 'win32')('keeps what lsof printed when it exits 1 because some processes are not visible', () => {
    fake.lsof = () => {
      throw Object.assign(new Error('lsof exited 1'), { status: 1, stdout: 'p100\nn/work/a\np101\nn/work/b\n' });
    };
    onPlatform('darwin', () => {
      expect(processCwds()).toEqual({ cwds: ['/work/a', '/work/b'], complete: true });
    });
  });
});
