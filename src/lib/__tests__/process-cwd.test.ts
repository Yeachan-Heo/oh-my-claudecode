import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { processCwds } from '../process-cwd.js';

const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Starts a long-lived child process whose working directory is a fresh temporary directory. */
function sleepInTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-process-cwd-')));
  dirs.push(dir);
  children.push(spawn('sleep', ['60'], { cwd: dir, stdio: 'ignore' }));
  return dir;
}

describe('processCwds', () => {
  it.skipIf(process.platform !== 'linux')('lists the working directory of a running process on Linux', () => {
    const dir = sleepInTempDir();

    expect(processCwds()).toContain(dir);
  });

  it.skipIf(process.platform !== 'linux')('reports a removed working directory under its original path', () => {
    const dir = sleepInTempDir();
    rmSync(dir, { recursive: true, force: true });

    expect(processCwds()).toContain(dir);
  });

  it.skipIf(process.platform !== 'darwin')('lists the working directory of a running process on macOS', () => {
    const dir = sleepInTempDir();

    expect(processCwds()).toContain(dir);
  });

  it('returns null on a platform where working directories are not listed', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(processCwds()).toBeNull();
    } finally {
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });
});
