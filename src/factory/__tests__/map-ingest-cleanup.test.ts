import { describe, it, expect, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});
import { spawn } from 'child_process';
import * as childProcess from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as fsModule from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { defaultGhRunner, drainTrackedChild, POSIX_TRACKED_GH_SCRIPT, TRACKED_GH_SCRIPT, TRACKED_IDENTITY_SCRIPT } from '../map-ingest.js';
import { acquireFileLockSync, lockPathFor } from '../../lib/file-lock.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../../platform/index.js';
import * as platform from '../../platform/index.js';

describe('tracked gh cleanup', () => {
  it.skipIf(process.platform !== 'linux')('drain bounds Windows descendant cleanup when the tracked PID is reused', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
    const identitySpy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('ticks:2');
    const root = mkdtempSync(join(tmpdir(), 'gh-drain-reused-'));
    const pidFile = join(root, 'gh.pid');
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(pidFile, JSON.stringify({ pid: unrelated.pid, start: 'ticks:1', token: 'unused-token' }));
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    spawnSyncMock.mockReturnValueOnce({ status: 0, stdout: 'no', stderr: '', output: [], pid: 1, signal: null });
    try {
      expect(drainTrackedChild(pidFile, 'unused-token', true)).toBe(true);
      const call = spawnSyncMock.mock.calls.find((c) => c[0] === 'powershell');
      expect(call).toBeDefined();
      const command = (call?.[1] as string[])[3] ?? '';
      expect(command).toContain('CreationDate');
      expect(command).toContain('-ge 1');
      expect(command).toContain('-lt 2');
      expect(isProcessAlive(unrelated.pid!)).toBe(true);
    } finally {
      unrelated.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        if (unrelated.exitCode !== null || unrelated.signalCode !== null) resolve();
        else unrelated.once('exit', () => resolve());
      });
      Object.defineProperty(process, 'platform', originalPlatform);
      identitySpy.mockRestore();
      spawnSyncMock.mockClear();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('drain treats an unavailable identity probe as unconfirmed and preserves the fence', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
    const identitySpy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue(null);
    const root = mkdtempSync(join(tmpdir(), 'gh-drain-unverified-'));
    const pidFile = join(root, 'gh.pid');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(pidFile, JSON.stringify({ pid: child.pid, start: 'recorded-start', token: 'unused-token' }));
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    spawnSyncMock.mockClear();
    try {
      expect(drainTrackedChild(pidFile, 'unused-token', false)).toBe(false);
      expect(spawnSyncMock.mock.calls.some((call) => call[0] === 'powershell')).toBe(false);
      expect(isProcessAlive(child.pid!)).toBe(true);
    } finally {
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      Object.defineProperty(process, 'platform', originalPlatform);
      identitySpy.mockRestore();
      spawnSyncMock.mockClear();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('drain refuses direct kills when the sidecar has no saved start identity', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
    const root = mkdtempSync(join(tmpdir(), 'gh-drain-nostart-'));
    const pidFile = join(root, 'gh.pid');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(pidFile, JSON.stringify({ pid: child.pid, start: null, token: 'unused-token' }));
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    spawnSyncMock.mockClear();
    try {
      expect(drainTrackedChild(pidFile, 'unused-token', false)).toBe(false);
      expect(spawnSyncMock.mock.calls.some((call) => call[0] === 'powershell')).toBe(false);
      expect(isProcessAlive(child.pid!)).toBe(true);
    } finally {
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      Object.defineProperty(process, 'platform', originalPlatform);
      spawnSyncMock.mockClear();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('confirms Windows direct cleanup when procfs is unavailable', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-drain-win-direct-'));
    const pidFile = join(root, 'gh.pid');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const start = getProcessStartIdentitySync(child.pid!);
    writeFileSync(pidFile, JSON.stringify({ pid: child.pid, start, token: 'unused-token' }));
    const identitySpy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue(start);
    const readdirMock = fsModule.readdirSync as unknown as ReturnType<typeof vi.fn>;
    const actualReaddir = readdirMock.getMockImplementation() as (...args: unknown[]) => unknown;
    readdirMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === '/proc') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return actualReaddir(...args);
    });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    try {
      expect(drainTrackedChild(pidFile, 'unused-token', true)).toBe(true);
    } finally {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      readdirMock.mockImplementation(actualReaddir);
      identitySpy.mockRestore();
      Object.defineProperty(process, 'platform', originalPlatform);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('drain reports unconfirmed when the tracked child kill is rejected', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-drain-killfail-'));
    const pidFile = join(root, 'gh.pid');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const start = getProcessStartIdentitySync(child.pid!);
    writeFileSync(pidFile, JSON.stringify({
      pid: child.pid,
      start,
      token: 'unused-token',
    }));
    const identitySpy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue(start);
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((...args: Parameters<typeof process.kill>) => {
      if (args[1] === 'SIGKILL') throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      return originalKill(...args);
    }) as typeof process.kill);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    try {
      expect(drainTrackedChild(pidFile, 'unused-token', false)).toBe(false);
      expect(killSpy).toHaveBeenCalledWith(child.pid, 'SIGKILL');
      expect(isProcessAlive(child.pid!)).toBe(true);
    } finally {
      killSpy.mockRestore();
      identitySpy.mockRestore();
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      Object.defineProperty(process, 'platform', originalPlatform);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('Windows wrapper preserves a cleanup fence and fails when descendant cleanup fails', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-win-descendant-fail-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const childPidFile = join(root, 'gh-child.pid');
    const marker = join(root, 'gh-ran');
    const pidFile = join(root, 'gh.pid');
    const script = join(bin, 'gh');
    writeFileSync(script, [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(0); }, 10000);`,
    ].join('\n'));
    chmodSync(script, 0o755);
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    const oldDelay = process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS = '3000';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });

    const readdirMock = fsModule.readdirSync as unknown as ReturnType<typeof vi.fn>;
    const actualReaddir = readdirMock.getMockImplementation() as (...args: unknown[]) => unknown;
    const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
    const actualSpawnSync = spawnSyncMock.getMockImplementation() as (...args: unknown[]) => unknown;
    readdirMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === '/proc') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return actualReaddir(...args);
    });
    spawnSyncMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === 'powershell') {
        return { status: 1, stdout: '', stderr: 'cleanup failed', output: [], pid: 1, signal: null };
      }
      return actualSpawnSync(...args);
    });
    const killer = spawn(process.execPath, [
      '-e',
      [
        "const fs = require('fs');",
        'const childPidFile = process.argv[1];',
        'const pidFile = process.argv[2];',
        'const deadline = Date.now() + 5000;',
        'const timer = setInterval(() => {',
        '  try {',
        '    if (fs.existsSync(childPidFile)) {',
        "      const sidecar = JSON.parse(fs.readFileSync(pidFile, 'utf8'));",
        '      if (Number.isInteger(sidecar.pid) && sidecar.pid > 0) {',
        "        process.kill(sidecar.pid, 'SIGKILL');",
        '        clearInterval(timer);',
        '        process.exit(0);',
        '      }',
        '    }',
        '  } catch {}',
        '  if (Date.now() > deadline) { clearInterval(timer); process.exit(1); }',
        '}, 5);',
      ].join('\n'),
      childPidFile,
      pidFile,
    ], { stdio: 'ignore' });

    let childPid: number | null = null;
    try {
      const result = defaultGhRunner(['--version'], { timeoutMs: 5000 });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('cleanup could not be confirmed');
      const sidecar = JSON.parse(readFileSync(pidFile, 'utf8')) as { cleanupPending?: boolean };
      expect(sidecar.cleanupPending).toBe(true);
      childPid = Number(readFileSync(childPidFile, 'utf8').trim());
      expect(isProcessAlive(childPid)).toBe(true);
      const killerCode = await new Promise<number | null>((resolve) => {
        if (killer.exitCode !== null) resolve(killer.exitCode);
        else killer.once('exit', (code) => resolve(code));
      });
      expect(killerCode).toBe(0);
    } finally {
      if (childPid !== null) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      if (killer.exitCode === null) killer.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        if (killer.exitCode !== null) resolve();
        else killer.once('exit', () => resolve());
      });
      readdirMock.mockImplementation(actualReaddir);
      spawnSyncMock.mockImplementation(actualSpawnSync);
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      if (oldDelay === undefined) delete process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS;
      else process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS = oldDelay;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('Windows wrapper enforces its child deadline before returning, then retries', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-win-deadline-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const childPidFile = join(root, 'gh-child.pid');
    const marker = join(root, 'gh-ran');
    const script = join(bin, 'gh');
    writeFileSync(script, [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(0); }, 800);`,
    ].join('\n'));
    chmodSync(script, 0o755);
    const pidFile = join(root, 'gh.pid');
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    try {
      const started = Date.now();
      const result = defaultGhRunner(['--version'], { timeoutMs: 300 });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(result.status).not.toBe(0);
      const childPid = Number(readFileSync(childPidFile, 'utf8').trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(isProcessAlive(childPid)).toBe(false);
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number; cleanupPending?: boolean };
      expect(recorded.pid).toBe(childPid);
      expect(recorded.cleanupPending).toBe(false);
      expect(isProcessAlive(recorded.pid)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(existsSync(marker)).toBe(false);

      writeFileSync(script, '#!/bin/sh\nprintf retried\n');
      chmodSync(script, 0o755);
      const retry = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(retry).toMatchObject({ status: 0, stdout: 'retried' });
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('drains an unpublished Windows child after a numeric nonzero wrapper exit', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-win-numeric-'));
    const marker = join(root, 'gh-ran');
    const pidFile = join(root, 'gh.pid');
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    const readdirMock = fsModule.readdirSync as unknown as ReturnType<typeof vi.fn>;
    const actualReaddir = readdirMock.getMockImplementation() as (...args: unknown[]) => unknown;
    const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
    const actualSpawnSync = spawnSyncMock.getMockImplementation() as (...args: unknown[]) => unknown;
    readdirMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === '/proc') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return actualReaddir(...args);
    });
    const spawned: { child: ReturnType<typeof spawn> | null } = { child: null };
    let powershellCalled = false;
    spawnSyncMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === 'powershell') {
        powershellCalled = true;
        if (spawned.child?.pid) { try { process.kill(spawned.child.pid, 'SIGKILL'); } catch { /* gone */ } }
        return { status: 0, stdout: '', stderr: '', output: [], pid: 1, signal: null };
      }
      if (args[0] === process.execPath && Array.isArray(args[1]) && args[1][0] === '-e' && String(args[1][1]).includes('OMC_FLEET_GH_TOKEN')) {
        const targetPidFile = String(args[1][2]);
        const token = (args[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env?.OMC_FLEET_GH_TOKEN;
        spawned.child = spawn(process.execPath, [
          '-e',
          `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'), 700)`,
        ], { stdio: 'ignore' });
        writeFileSync(targetPidFile, JSON.stringify({ pid: 999999999, start: 'ticks:1', token }));
        return { status: 7, stdout: '', stderr: 'wrapper failed', output: [], pid: 1, signal: null };
      }
      return actualSpawnSync(...args);
    });
    try {
      const result = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(result.status).toBe(7);
      expect(powershellCalled).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 900));
      const child = spawned.child as ReturnType<typeof spawn> | null;
      expect(child?.pid).toBeGreaterThan(0);
      expect(isProcessAlive(child!.pid!)).toBe(false);
      expect(existsSync(marker)).toBe(false);
    } finally {
      const child = spawned.child as ReturnType<typeof spawn> | null;
      if (child?.pid) {
        try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ }
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => child.once('exit', () => resolve()));
        }
      }
      readdirMock.mockImplementation(actualReaddir);
      spawnSyncMock.mockImplementation(actualSpawnSync);
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('retains the fence when numeric nonzero wrapper exit orphan cleanup is unconfirmed', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-win-numeric-fence-'));
    const marker = join(root, 'gh-ran');
    const pidFile = join(root, 'gh.pid');
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    const readdirMock = fsModule.readdirSync as unknown as ReturnType<typeof vi.fn>;
    const actualReaddir = readdirMock.getMockImplementation() as (...args: unknown[]) => unknown;
    const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
    const actualSpawnSync = spawnSyncMock.getMockImplementation() as (...args: unknown[]) => unknown;
    readdirMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === '/proc') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return actualReaddir(...args);
    });
    const spawned: { child: ReturnType<typeof spawn> | null } = { child: null };
    spawnSyncMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === 'powershell') {
        return { status: 1, stdout: '', stderr: 'cleanup failed', output: [], pid: 1, signal: null };
      }
      if (args[0] === process.execPath && Array.isArray(args[1]) && args[1][0] === '-e' && String(args[1][1]).includes('OMC_FLEET_GH_TOKEN')) {
        const targetPidFile = String(args[1][2]);
        const token = (args[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env?.OMC_FLEET_GH_TOKEN;
        spawned.child = spawn(process.execPath, [
          '-e',
          `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'), 10000)`,
        ], { stdio: 'ignore' });
        writeFileSync(targetPidFile, JSON.stringify({ pid: 999999999, start: 'ticks:1', token }));
        return { status: 7, stdout: '', stderr: 'wrapper failed', output: [], pid: 1, signal: null };
      }
      return actualSpawnSync(...args);
    });
    try {
      const result = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(result.status).toBe(7);
      expect(result.stderr).toContain('cleanup could not be confirmed');
      const sidecar = JSON.parse(readFileSync(pidFile, 'utf8')) as { cleanupPending?: boolean };
      expect(sidecar.cleanupPending).toBe(true);
      const child = spawned.child as ReturnType<typeof spawn> | null;
      expect(child?.pid).toBeGreaterThan(0);
      expect(isProcessAlive(child!.pid!)).toBe(true);
    } finally {
      const child = spawned.child as ReturnType<typeof spawn> | null;
      if (child?.pid) {
        try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ }
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => child.once('exit', () => resolve()));
        }
      }
      readdirMock.mockImplementation(actualReaddir);
      spawnSyncMock.mockImplementation(actualSpawnSync);
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('captures and falls back from Windows child identity probes', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-win-identity-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nprintf win-ok\n');
    chmodSync(join(bin, 'gh'), 0o755);
    const powershell = join(bin, 'powershell');
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    const oldPlatform = process.env.OMC_FLEET_GH_TEST_PLATFORM;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_TEST_PLATFORM = 'win32';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    try {
      writeFileSync(powershell, '#!/bin/sh\nprintf 123456789\n');
      chmodSync(powershell, 0o755);
      const okPidFile = join(root, 'ok.pid');
      process.env.OMC_FLEET_GH_PID_FILE = okPidFile;
      expect(defaultGhRunner(['--version'], { timeoutMs: 2000 })).toMatchObject({ status: 0, stdout: 'win-ok' });
      const captured = JSON.parse(readFileSync(okPidFile, 'utf8')) as { pid: number; start: string | null };
      expect(Number.isInteger(captured.pid)).toBe(true);
      expect(captured.start).toBe('ticks:123456789');

      writeFileSync(powershell, '#!/bin/sh\nexit 1\n');
      chmodSync(powershell, 0o755);
      const fallbackPidFile = join(root, 'fallback.pid');
      process.env.OMC_FLEET_GH_PID_FILE = fallbackPidFile;
      expect(defaultGhRunner(['--version'], { timeoutMs: 2000 })).toMatchObject({ status: 0, stdout: 'win-ok' });
      const fallback = JSON.parse(readFileSync(fallbackPidFile, 'utf8')) as { pid: number; start: string | null };
      expect(Number.isInteger(fallback.pid)).toBe(true);
      expect(fallback.start).toBeNull();
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      if (oldPlatform === undefined) delete process.env.OMC_FLEET_GH_TEST_PLATFORM;
      else process.env.OMC_FLEET_GH_TEST_PLATFORM = oldPlatform;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('retains the fence when Windows descendant cleanup reports a CIM error with status 0', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-win-cim-error-'));
    const pidFile = join(root, 'gh.pid');
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    const readdirMock = fsModule.readdirSync as unknown as ReturnType<typeof vi.fn>;
    const actualReaddir = readdirMock.getMockImplementation() as (...args: unknown[]) => unknown;
    const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
    const actualSpawnSync = spawnSyncMock.getMockImplementation() as (...args: unknown[]) => unknown;
    readdirMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === '/proc') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return actualReaddir(...args);
    });
    let cleanupCommand = '';
    spawnSyncMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === 'powershell') {
        cleanupCommand = String((args[1] as string[])[3] ?? '');
        return { status: 0, stdout: '', stderr: 'Get-CimInstance failed', output: [], pid: 1, signal: null };
      }
      if (args[0] === process.execPath && Array.isArray(args[1]) && args[1][0] === '-e' && String(args[1][1]).includes('OMC_FLEET_GH_TOKEN')) {
        const targetPidFile = String(args[1][2]);
        const token = (args[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env?.OMC_FLEET_GH_TOKEN;
        writeFileSync(targetPidFile, JSON.stringify({ pid: 999999999, start: 'ticks:1', token }));
        return { status: 7, stdout: '', stderr: 'wrapper failed', output: [], pid: 1, signal: null };
      }
      return actualSpawnSync(...args);
    });
    try {
      const result = defaultGhRunner(['--version'], { timeoutMs: 1000 });
      expect(result.status).toBe(7);
      expect(result.stderr).toContain('cleanup could not be confirmed');
      const sidecar = JSON.parse(readFileSync(pidFile, 'utf8')) as { cleanupPending?: boolean };
      expect(sidecar.cleanupPending).toBe(true);
      expect(cleanupCommand).toContain("$ErrorActionPreference = 'Stop'");
      expect(cleanupCommand).toContain('-ErrorAction Stop');
      expect(cleanupCommand).toContain('CreationDate');
      expect(cleanupCommand).toContain('-ge 1');
    } finally {
      readdirMock.mockImplementation(actualReaddir);
      spawnSyncMock.mockImplementation(actualSpawnSync);
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('publishes a live POSIX shell fence before the identity helper finishes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-posix-prepublish-'));
    const pidFile = join(root, 'gh.pid');
    writeFileSync(pidFile, 'pending');
    const nodeBin = join(root, 'node-bin');
    writeFileSync(nodeBin, '#!/bin/sh\nsleep 2\nexit 1\n');
    chmodSync(nodeBin, 0o755);
    const shell = spawn('sh', ['-c', POSIX_TRACKED_GH_SCRIPT, 'omc-gh', pidFile, nodeBin, 'helper']);
    try {
      let sidecar: unknown = null;
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        try {
          const raw = readFileSync(pidFile, 'utf8');
          if (raw.trim().startsWith('{')) {
            sidecar = JSON.parse(raw);
            break;
          }
        } catch { /* not published yet */ }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(sidecar).toMatchObject({ pid: shell.pid, start: null });
      const lockPath = lockPathFor(join(root, 'data.json'));
      const handle = acquireFileLockSync(lockPath, {
        staleLockMs: 0,
        incompleteGraceMs: 0,
        relatedPidFiles: [pidFile],
      });
      expect(handle).toBeNull();
    } finally {
      try { shell.kill('SIGKILL'); } catch { /* gone */ }
      await new Promise<void>((resolve) => {
        if (shell.exitCode !== null || shell.signalCode !== null) resolve();
        else shell.once('exit', () => resolve());
      });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('a timed-out POSIX identity helper cannot overwrite a replacement sidecar', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-posix-helper-'));
    const pidFile = join(root, 'gh.pid');
    writeFileSync(pidFile, 'pending');
    const binDir = join(root, 'bin');
    mkdirSync(binDir);
    const fakePowerShell = join(binDir, 'powershell');
    writeFileSync(fakePowerShell, '#!/bin/sh\nsleep 1\necho 12345\n');
    chmodSync(fakePowerShell, 0o755);
    const shell = spawn('sh', ['-c', POSIX_TRACKED_GH_SCRIPT, 'omc-gh', pidFile, process.execPath, TRACKED_IDENTITY_SCRIPT], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        OMC_FLEET_GH_TEST_PLATFORM: 'win32',
        OMC_FLEET_GH_TOKEN: 'old-token',
      },
      stdio: 'ignore',
    });
    try {
      let published: unknown = null;
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        try {
          const parsed = JSON.parse(readFileSync(pidFile, 'utf8')) as Record<string, unknown>;
          if (parsed.pid === shell.pid && parsed.token === 'old-token') {
            published = parsed;
            break;
          }
        } catch { /* not published yet */ }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(published).toMatchObject({ pid: shell.pid, start: null, token: 'old-token' });
      shell.kill('SIGKILL');
      await new Promise<void>((resolve) => shell.once('exit', () => resolve()));
      const replacement = { pid: 123456789, start: 'ticks:1', token: 'new-token' };
      writeFileSync(pidFile, JSON.stringify(replacement));
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(JSON.parse(readFileSync(pidFile, 'utf8'))).toEqual(replacement);
    } finally {
      try { shell.kill('SIGKILL'); } catch { /* gone */ }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('drains a timed-out POSIX identity helper before returning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-posix-timeout-'));
    const pidFile = join(root, 'gh.pid');
    const helperMarker = join(root, 'helper.pid');
    const binDir = join(root, 'bin');
    mkdirSync(binDir);
    const fakePowerShell = join(binDir, 'powershell');
    writeFileSync(fakePowerShell, `#!/bin/sh\necho $$ > ${JSON.stringify(helperMarker)}\nexec /bin/sleep 30\n`);
    chmodSync(fakePowerShell, 0o755);
    const savedEnv = {
      PATH: process.env.PATH,
      OMC_FLEET_GH_PID_FILE: process.env.OMC_FLEET_GH_PID_FILE,
      OMC_FLEET_GH_TEST_PLATFORM: process.env.OMC_FLEET_GH_TEST_PLATFORM,
    };
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    process.env.OMC_FLEET_GH_TEST_PLATFORM = 'win32';
    try {
      const result = defaultGhRunner(['--version'], { timeoutMs: 1000 });
      expect(result.stderr).not.toContain('cleanup could not be confirmed');
      expect(existsSync(helperMarker)).toBe(true);
      const helperPid = Number(readFileSync(helperMarker, 'utf8').trim());
      expect(Number.isInteger(helperPid) && helperPid > 0).toBe(true);
      const deadline = Date.now() + 5000;
      while (isProcessAlive(helperPid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(isProcessAlive(helperPid)).toBe(false);
    } finally {
      if (savedEnv.PATH === undefined) delete process.env.PATH;
      else process.env.PATH = savedEnv.PATH;
      if (savedEnv.OMC_FLEET_GH_PID_FILE === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = savedEnv.OMC_FLEET_GH_PID_FILE;
      if (savedEnv.OMC_FLEET_GH_TEST_PLATFORM === undefined) delete process.env.OMC_FLEET_GH_TEST_PLATFORM;
      else process.env.OMC_FLEET_GH_TEST_PLATFORM = savedEnv.OMC_FLEET_GH_TEST_PLATFORM;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('stale Windows wrapper completion leaves a replacement sidecar intact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-win-stale-wrapper-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const pidFile = join(root, 'gh.pid');
    const replacement = { pid: 123456789, start: 'ticks:1', token: 'replacement-token' };
    writeFileSync(join(bin, 'gh'), [
      '#!/usr/bin/env node',
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, ${JSON.stringify(JSON.stringify(replacement))});`,
    ].join('\n'));
    chmodSync(join(bin, 'gh'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    try {
      const child = spawn(process.execPath, ['-e', TRACKED_GH_SCRIPT, pidFile, '2000', '--version'], {
        env: { ...process.env, OMC_FLEET_GH_TOKEN: 'old-token' },
        stdio: 'ignore',
      });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', () => resolve());
      });
      expect(JSON.parse(readFileSync(pidFile, 'utf8'))).toEqual(replacement);
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('records completion when a published Windows child exits nonzero normally', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-win-normal-fail-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 3\n');
    chmodSync(join(bin, 'gh'), 0o755);
    const pidFile = join(root, 'gh.pid');
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    const readdirMock = fsModule.readdirSync as unknown as ReturnType<typeof vi.fn>;
    const actualReaddir = readdirMock.getMockImplementation() as (...args: unknown[]) => unknown;
    readdirMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === '/proc') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return actualReaddir(...args);
    });
    try {
      const result = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(result.status).toBe(3);
      expect(result.stderr).toBe('');
      const sidecar = JSON.parse(readFileSync(pidFile, 'utf8')) as { cleanupPending?: boolean };
      expect(sidecar.cleanupPending).toBe(false);
    } finally {
      readdirMock.mockImplementation(actualReaddir);
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('enforces the Windows child deadline while the identity probe blocks', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-win-identity-deadline-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const marker = join(root, 'gh-ran');
    writeFileSync(join(bin, 'gh'), [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(0); }, 300);`,
    ].join('\n'));
    chmodSync(join(bin, 'gh'), 0o755);
    writeFileSync(join(bin, 'powershell'), [
      '#!/usr/bin/env node',
      "setTimeout(() => process.stdout.write('123456789'), 500);",
    ].join('\n'));
    chmodSync(join(bin, 'powershell'), 0o755);
    const pidFile = join(root, 'gh.pid');
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    const oldPlatform = process.env.OMC_FLEET_GH_TEST_PLATFORM;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    process.env.OMC_FLEET_GH_TEST_PLATFORM = 'win32';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    try {
      const result = defaultGhRunner(['--version'], { timeoutMs: 100 });
      expect(result.status).not.toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(existsSync(marker)).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      if (oldPlatform === undefined) delete process.env.OMC_FLEET_GH_TEST_PLATFORM;
      else process.env.OMC_FLEET_GH_TEST_PLATFORM = oldPlatform;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
