/**
 * Private geckodriver folder for the controlled browser launcher: scripts/lib/geckodriver-cache.mjs.
 *
 * Every case gets its own root under a temporary folder. The "geckodriver" programs are small shell scripts that answer
 * --version, so nothing is downloaded. The live process of one case is ended in afterEach, and that hook checks it is gone.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAlive } from '../../scripts/lib/browser-session.mjs';
import { openGeckodriverCache } from '../../scripts/lib/geckodriver-cache.mjs';

const WORKING = 'if [ "$1" = "--version" ]; then echo "geckodriver 0.36.0"; exit 0; fi\nexit 2';
const BROKEN = 'exit 1';
const PID = process.pid;

let sandboxes: string[] = [];
let children: ChildProcess[] = [];

beforeEach(() => {
  sandboxes = [];
  children = [];
});

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    expect(isAlive(child.pid)).toBe(false);
  }
  for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
});

// A fresh temporary folder per case; the cache root is a child of it, so a case never sees another case's files.
function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-geckodriver-'));
  sandboxes.push(dir);
  return dir;
}

function writeProgram(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

// Runs `fn` with console.error replaced and returns the messages it received.
function captureErrors(fn: () => void): unknown[][] {
  const calls: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    calls.push(args);
  };
  try {
    fn();
  } finally {
    console.error = original;
  }
  return calls;
}

describe('openGeckodriverCache env', () => {
  it('points GECKODRIVER_CACHE_DIR at a private run folder when no program is cached', () => {
    const root = join(sandbox(), '.geckodriver');
    const session = openGeckodriverCache({ root, pid: PID });
    const runDir = join(root, `run-${PID}`);

    expect(session.env.GECKODRIVER_CACHE_DIR).toBe(runDir);
    expect(mode(root)).toBe(0o700);
    expect(mode(runDir)).toBe(0o700);

    session.close();
    expect(existsSync(runDir)).toBe(false);
    expect(existsSync(join(root, 'geckodriver'))).toBe(false);
    expect(mode(root)).toBe(0o700);
  });

  it('tightens the permissions of an existing root to 0700', () => {
    const root = join(sandbox(), '.geckodriver');
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o755);

    const session = openGeckodriverCache({ root, pid: PID });
    expect(mode(root)).toBe(0o700);
    session.close();
  });

  it('points GECKODRIVER_CACHE_DIR at the root when the program is already cached, and close changes nothing', () => {
    const root = join(sandbox(), '.geckodriver');
    mkdirSync(root, { recursive: true });
    writeProgram(join(root, 'geckodriver'), WORKING);

    const session = openGeckodriverCache({ root, pid: PID });
    expect(session.env.GECKODRIVER_CACHE_DIR).toBe(root);
    expect(existsSync(join(root, `run-${PID}`))).toBe(false);

    session.close();
    expect(readFileSync(join(root, 'geckodriver'), 'utf8')).toContain('--version');
    expect(existsSync(join(root, `run-${PID}`))).toBe(false);
  });

  it('uses ~/.omc/browser/.geckodriver when no root is given', () => {
    const home = sandbox();
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const session = openGeckodriverCache({ pid: PID });
      expect(session.env.GECKODRIVER_CACHE_DIR).toBe(join(home, '.omc', 'browser', '.geckodriver', `run-${PID}`));
      session.close();
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });
});

describe('openGeckodriverCache close', () => {
  it('moves a program that runs --version from the run folder into root', () => {
    const root = join(sandbox(), '.geckodriver');
    const session = openGeckodriverCache({ root, pid: PID });
    writeProgram(join(session.env.GECKODRIVER_CACHE_DIR, 'geckodriver'), WORKING);

    const errors = captureErrors(() => session.close());

    expect(errors).toEqual([]);
    expect(readFileSync(join(root, 'geckodriver'), 'utf8')).toContain('--version');
    expect(mode(join(root, 'geckodriver'))).toBe(0o755);
    expect(existsSync(join(root, `run-${PID}`))).toBe(false);
  });

  it('removes a program that exits non-zero on --version and reports it once', () => {
    const root = join(sandbox(), '.geckodriver');
    const session = openGeckodriverCache({ root, pid: PID });
    writeProgram(join(session.env.GECKODRIVER_CACHE_DIR, 'geckodriver'), BROKEN);

    const errors = captureErrors(() => session.close());

    expect(errors.length).toBe(1);
    expect(String(errors[0][0])).toContain('geckodriver was not kept');
    expect(existsSync(join(root, 'geckodriver'))).toBe(false);
    expect(existsSync(join(root, `run-${PID}`))).toBe(false);
  });

  it('removes a file that cannot be run instead of moving it', () => {
    const root = join(sandbox(), '.geckodriver');
    const session = openGeckodriverCache({ root, pid: PID });
    writeFileSync(join(session.env.GECKODRIVER_CACHE_DIR, 'geckodriver'), 'not a program', { mode: 0o755 });

    const errors = captureErrors(() => session.close());

    expect(errors.length).toBe(1);
    expect(existsSync(join(root, 'geckodriver'))).toBe(false);
    expect(existsSync(join(root, `run-${PID}`))).toBe(false);
  });

  it('leaves a program that root already has and drops the run folder', () => {
    const root = join(sandbox(), '.geckodriver');
    const session = openGeckodriverCache({ root, pid: PID });
    writeProgram(join(session.env.GECKODRIVER_CACHE_DIR, 'geckodriver'), WORKING);
    writeFileSync(join(root, 'geckodriver'), 'kept by another session');

    const errors = captureErrors(() => session.close());

    expect(errors).toEqual([]);
    expect(readFileSync(join(root, 'geckodriver'), 'utf8')).toBe('kept by another session');
    expect(existsSync(join(root, `run-${PID}`))).toBe(false);
  });
});

describe('openGeckodriverCache sessions', () => {
  it('keeps one program for two sessions that run one after another', () => {
    const root = join(sandbox(), '.geckodriver');
    const first = openGeckodriverCache({ root, pid: PID });
    writeProgram(join(first.env.GECKODRIVER_CACHE_DIR, 'geckodriver'), WORKING);
    first.close();

    const second = openGeckodriverCache({ root, pid: PID });
    expect(second.env.GECKODRIVER_CACHE_DIR).toBe(root);
    const errors = captureErrors(() => second.close());

    expect(errors).toEqual([]);
    expect(existsSync(join(root, 'geckodriver'))).toBe(true);
    expect(existsSync(join(root, `run-${PID}`))).toBe(false);
  });

  it('lets a second session close after the first one moved the program, without an error', () => {
    const root = join(sandbox(), '.geckodriver');
    const first = openGeckodriverCache({ root, pid: PID });
    const second = openGeckodriverCache({ root, pid: PID });
    expect(first.env.GECKODRIVER_CACHE_DIR).toBe(second.env.GECKODRIVER_CACHE_DIR);
    writeProgram(join(first.env.GECKODRIVER_CACHE_DIR, 'geckodriver'), WORKING);

    const errors = captureErrors(() => {
      first.close();
      second.close();
    });

    expect(errors).toEqual([]);
    expect(existsSync(join(root, 'geckodriver'))).toBe(true);
    expect(existsSync(join(root, `run-${PID}`))).toBe(false);
  });
});

describe('openGeckodriverCache start-up cleanup', () => {
  it('removes run folders of dead processes and keeps those of live ones', () => {
    const root = join(sandbox(), '.geckodriver');
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(child);
    const live = child.pid as number;
    expect(isAlive(dead)).toBe(false);
    expect(isAlive(live)).toBe(true);

    for (const pid of [dead, live]) {
      mkdirSync(join(root, `run-${pid}`), { recursive: true });
      writeFileSync(join(root, `run-${pid}`, 'geckodriver'), 'partial download');
    }

    const session = openGeckodriverCache({ root, pid: PID });

    expect(existsSync(join(root, `run-${dead}`))).toBe(false);
    expect(readFileSync(join(root, `run-${live}`, 'geckodriver'), 'utf8')).toBe('partial download');
    session.close();
  });
});
