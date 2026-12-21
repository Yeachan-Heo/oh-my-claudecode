import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeGhProcessCount, runGhProcess, terminateActiveGhProcesses } from '../gh-process.js';

const FAKE_GH = `#!${process.execPath}
const fs = require('fs');
const { spawn } = require('child_process');
const mode = process.env.TEST_MODE;
if (mode === 'utf8-split') {
  const buf = Buffer.from('😀', 'utf8');
  process.stdout.write(buf.subarray(0, 2));
  setTimeout(() => process.stdout.write(buf.subarray(2)), 30);
} else if (mode === 'hang-solo') {
  fs.writeFileSync(process.env.TEST_LEADER_PID_FILE, String(process.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'flood-out' || mode === 'flood-err' || mode === 'hang-tree') {
  fs.writeFileSync(process.env.TEST_LEADER_PID_FILE, String(process.pid));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.TEST_CHILD_PID_FILE, String(child.pid));
  if (mode === 'flood-out') {
    const timer = setInterval(() => process.stdout.write('x'.repeat(4096)), 5);
    setTimeout(() => clearInterval(timer), 2000);
  } else if (mode === 'flood-err') {
    const timer = setInterval(() => process.stderr.write('e'.repeat(4096)), 5);
    setTimeout(() => clearInterval(timer), 2000);
  }
  setInterval(() => {}, 1000);
}
`;

describe.skipIf(process.platform === 'win32')('gh process helper', () => {
  let root: string;
  let bin: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-gh-process-'));
    bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const envFor = (mode: string): NodeJS.ProcessEnv => ({
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    TEST_MODE: mode,
    TEST_LEADER_PID_FILE: join(root, `${mode}-leader.pid`),
    TEST_CHILD_PID_FILE: join(root, `${mode}-child.pid`),
  });

  const expectDead = async (pidFile: string): Promise<void> => {
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(Number.isInteger(pid)).toBe(true);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3_000 });
  };

  it.each(['flood-out', 'flood-err'])('rejects and kills the process tree on %s overflow', async (mode) => {
    const env = envFor(mode);
    await expect(
      runGhProcess(['issue', 'view'], { timeoutMs: 5_000, maxBufferBytes: 1024, killGraceMs: 50, env }),
    ).rejects.toThrow(/output exceeded/);
    await expectDead(env.TEST_LEADER_PID_FILE as string);
    await expectDead(env.TEST_CHILD_PID_FILE as string);
  });

  it('rejects gh launch failures and clears active child tracking', async () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    await expect(
      runGhProcess(['issue', 'view'], {
        timeoutMs: 1_000,
        maxBufferBytes: 1024,
        env: { ...process.env, PATH: empty },
      }),
    ).rejects.toThrow(/ENOENT/);
    expect(activeGhProcessCount()).toBe(0);
  });

  it.each(['missing', 'nonzero'])('falls back to child.kill when taskkill fails on Windows (%s)', async (kind) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const originalPath = process.env.PATH;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const env = envFor('hang-solo');
      delete env.TEST_CHILD_PID_FILE;
      if (kind === 'nonzero') {
        const taskkillBin = join(root, 'taskkill-bin');
        mkdirSync(taskkillBin);
        writeFileSync(join(taskkillBin, 'taskkill'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        process.env.PATH = `${taskkillBin}${delimiter}${originalPath ?? ''}`;
      }
      await expect(
        runGhProcess(['issue', 'view'], {
          timeoutMs: 150,
          maxBufferBytes: 1024,
          killGraceMs: 50,
          env,
        }),
      ).rejects.toThrow(/timed out/);
      await expectDead(env.TEST_LEADER_PID_FILE as string);
      expect(activeGhProcessCount()).toBe(0);
    } finally {
      process.env.PATH = originalPath;
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  it('preserves multibyte UTF-8 split across stream chunks', async () => {
    const output = await runGhProcess(['issue', 'view'], {
      timeoutMs: 5_000,
      maxBufferBytes: 1024,
      env: envFor('utf8-split'),
    });
    expect(output).toBe('😀');
  });

  it('kills active gh process groups on shutdown', async () => {
    const env = envFor('hang-tree');
    const pending = runGhProcess(['issue', 'view'], {
      timeoutMs: 10_000,
      maxBufferBytes: 1024,
      killGraceMs: 50,
      env,
    });
    await vi.waitFor(() => expect(existsSync(env.TEST_CHILD_PID_FILE as string)).toBe(true), { timeout: 2_000 });
    terminateActiveGhProcesses();
    await expect(pending).rejects.toThrow();
    await expectDead(env.TEST_LEADER_PID_FILE as string);
    await expectDead(env.TEST_CHILD_PID_FILE as string);
  });
});
