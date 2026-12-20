import { describe, it, expect, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync), readFileSync: vi.fn(actual.readFileSync), rmSync: vi.fn(actual.rmSync) };
});
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});
vi.mock('../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/atomic-write.js')>();
  return { ...actual, atomicWriteJsonSync: vi.fn(actual.atomicWriteJsonSync) };
});
import { spawn } from 'child_process';
import * as childProcess from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as fsModule from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import { defaultGhRunner, type GhRunner } from '../map-ingest.js';
import { isProcessAlive } from '../../platform/index.js';
import * as atomicWriteModule from '../../lib/atomic-write.js';
import { rearmFleetPr, recordFleetRound, readFleetState, type FleetContext } from '../../features/pr-fleet/index.js';

function isRunning(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    const state = closeParen >= 0 ? stat.charAt(closeParen + 2) : '';
    return state !== 'Z' && state !== 'X';
  } catch {
    return true;
  }
}

describe('defaultGhRunner tracking', () => {
  it.skipIf(process.platform === 'win32')('publishes the child PID to the tracking file when requested', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const script = join(bin, 'gh');
    writeFileSync(script, "#!/usr/bin/env node\nprocess.stdout.write('x'.repeat(1000000));\n");
    chmodSync(script, 0o755);
    const pidFile = join(root, 'gh.pid');
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    try {
      const result = defaultGhRunner(['--version']);
      expect(result.status).toBe(0);
      expect(result.stdout).toHaveLength(1_000_000);
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number; start: string | null };
      expect(Number.isInteger(recorded.pid)).toBe(true);
      expect(recorded.pid).not.toBe(process.pid);
      expect(typeof recorded.start).toBe('string');
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('Windows wrapper branch publishes the actual gh child PID', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-win-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const childPidFile = join(root, 'gh-child.pid');
    const script = join(bin, 'gh');
    writeFileSync(script, `#!/bin/sh\necho $$ > '${childPidFile}'\nprintf win-ok\n`);
    chmodSync(script, 0o755);
    const pidFile = join(root, 'gh.pid');
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    try {
      const result = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(result).toMatchObject({ status: 0, stdout: 'win-ok' });
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number };
      expect(recorded.pid).toBe(Number(readFileSync(childPidFile, 'utf8').trim()));
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('drains the actual gh child when the Windows wrapper is terminated', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-win-kill-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const childPidFile = join(root, 'gh-child.pid');
    const wrapperPidFile = join(root, 'gh-wrapper.pid');
    const marker = join(root, 'gh-ran');
    const script = join(bin, 'gh');
    writeFileSync(script, [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
      `fs.writeFileSync(${JSON.stringify(wrapperPidFile)}, String(process.ppid));`,
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(0); }, 30000);`,
    ].join('\n'));
    chmodSync(script, 0o755);
    const pidFile = join(root, 'gh.pid');
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    const killer = spawn(process.execPath, [
      '-e',
      [
        "const fs = require('fs');",
        'const pidFile = process.argv[1];',
        'const deadline = Date.now() + 5000;',
        'const timer = setInterval(() => {',
        '  try {',
        "    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());",
        '    if (Number.isInteger(pid) && pid > 0) {',
        "      process.kill(pid, 'SIGKILL');",
        '      clearInterval(timer);',
        '      process.exit(0);',
        '    }',
        '  } catch {}',
        '  if (Date.now() > deadline) { clearInterval(timer); process.exit(1); }',
        '}, 10);',
      ].join('\n'),
      wrapperPidFile,
    ], { stdio: 'ignore' });
    let childPid: number | null = null;
    try {
      const started = Date.now();
      const result = defaultGhRunner(['--version'], { timeoutMs: 5000 });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(result.status).not.toBe(0);
      childPid = Number(readFileSync(childPidFile, 'utf8').trim());
      const wrapperPid = Number(readFileSync(wrapperPidFile, 'utf8').trim());
      const isRunning = (pid: number): boolean => {
        if (!isProcessAlive(pid)) return false;
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
          const closeParen = stat.lastIndexOf(')');
          const state = closeParen >= 0 ? stat.charAt(closeParen + 2) : '';
          return state !== 'Z' && state !== 'X';
        } catch {
          return true;
        }
      };
      expect(isRunning(wrapperPid)).toBe(false);
      expect(isRunning(childPid)).toBe(false);
      expect(existsSync(marker)).toBe(false);
      const killerCode = await new Promise<number | null>((resolve) => {
        if (killer.exitCode !== null) resolve(killer.exitCode);
        else killer.once('exit', (code) => resolve(code));
      });
      expect(killerCode).toBe(0);

      writeFileSync(script, '#!/bin/sh\nprintf retried\n');
      chmodSync(script, 0o755);
      const retry = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(retry).toMatchObject({ status: 0, stdout: 'retried' });
    } finally {
      if (childPid !== null) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      if (killer.exitCode === null) killer.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        if (killer.exitCode !== null) resolve();
        else killer.once('exit', () => resolve());
      });
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('Windows descendant cleanup drains an unpublished gh child without procfs, then retries', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-win-descendant-'));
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
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(0); }, 400);`,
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
    let hideProc = true;
    readdirMock.mockImplementation((...args: unknown[]) => {
      if (hideProc && args[0] === '/proc') {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return actualReaddir(...args);
    });
    let powershellCalled = false;
    spawnSyncMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === 'powershell') {
        powershellCalled = true;
        if (existsSync(childPidFile)) {
          const childPid = Number(readFileSync(childPidFile, 'utf8').trim());
          if (Number.isInteger(childPid) && childPid > 0) {
            try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
          }
        }
        return { status: 0, stdout: '', stderr: '', output: [], pid: 1, signal: null };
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
      expect(powershellCalled).toBe(true);
      childPid = Number(readFileSync(childPidFile, 'utf8').trim());
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(existsSync(marker)).toBe(false);
      expect(isRunning(childPid)).toBe(false);
      const killerCode = await new Promise<number | null>((resolve) => {
        if (killer.exitCode !== null) resolve(killer.exitCode);
        else killer.once('exit', (code) => resolve(code));
      });
      expect(killerCode).toBe(0);

      hideProc = false;
      delete process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS;
      writeFileSync(script, '#!/bin/sh\nprintf retried\n');
      chmodSync(script, 0o755);
      const retry = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(retry).toMatchObject({ status: 0, stdout: 'retried' });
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


  it.skipIf(process.platform !== 'linux')('fleet cleanup preserves an unmarked fence when atomic cleanup-state publication fails', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-fleet-fence-'));
    const stateDir = join(root, 'state');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const childPidFile = join(root, 'gh-child.pid');
    const marker = join(root, 'gh-ran');
    const script = join(bin, 'gh');
    writeFileSync(script, [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
      "try { process.kill(process.ppid, 'SIGKILL'); } catch {}",
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(0); }, 10000);`,
    ].join('\n'));
    chmodSync(script, 0o755);
    const makeRunner = (calls: string[][]): GhRunner => (args) => {
      calls.push(args);
      if (args[0] === 'pr' && args[1] === 'view') {
        return { status: 0, stdout: JSON.stringify({ comments: [] }), stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const initialCalls: string[][] = [];
    const baseCtx: FleetContext = {
      stateDir, gh: makeRunner(initialCalls), settings: { maxRounds: 8 }, now: Date.now(), enabled: true, stateLockTimeoutMs: 100,
    };
    recordFleetRound(baseCtx, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    const digest = createHash('sha256').update('o/r#12').digest('hex').slice(0, 24);
    const pidFile = join(stateDir, 'pr-fleet-locks', `${digest}.lock.child`);

    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    const oldDelay = process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS = '3000';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });

    const readdirMock = fsModule.readdirSync as unknown as ReturnType<typeof vi.fn>;
    const actualReaddir = readdirMock.getMockImplementation() as (...args: unknown[]) => unknown;
    const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
    const actualSpawnSync = spawnSyncMock.getMockImplementation() as (...args: unknown[]) => unknown;
    const atomicMock = atomicWriteModule.atomicWriteJsonSync as unknown as ReturnType<typeof vi.fn>;
    const actualAtomic = atomicMock.getMockImplementation() as (...args: unknown[]) => unknown;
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
    atomicMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === pidFile) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      return actualAtomic(...args);
    });

    let childPid: number | null = null;
    try {
      expect(() => rearmFleetPr({ ...baseCtx, gh: defaultGhRunner, now: Date.now() }, 'o/r', 12)).toThrow();
      expect(existsSync(pidFile)).toBe(true);
      const sidecar = JSON.parse(readFileSync(pidFile, 'utf8')) as { cleanupPending?: boolean; token?: string };
      expect(sidecar.cleanupPending).toBeUndefined();
      expect(typeof sidecar.token).toBe('string');
      childPid = Number(readFileSync(childPidFile, 'utf8').trim());
      expect(isProcessAlive(childPid)).toBe(true);

      atomicMock.mockImplementation(actualAtomic);
      readdirMock.mockImplementation(actualReaddir);
      spawnSyncMock.mockImplementation(actualSpawnSync);
      Object.defineProperty(process, 'platform', originalPlatform);
      delete process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS;

      const blockedCalls: string[][] = [];
      expect(() => rearmFleetPr({ ...baseCtx, gh: makeRunner(blockedCalls), stateLockTimeoutMs: 100 }, 'o/r', 12)).toThrow(/Failed to acquire file lock/);
      expect(blockedCalls).toEqual([]);
      expect(isProcessAlive(childPid)).toBe(true);

      try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
      const deadline = Date.now() + 2000;
      while (isRunning(childPid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(isRunning(childPid)).toBe(false);

      const retryCalls: string[][] = [];
      const rearmed = rearmFleetPr({ ...baseCtx, gh: makeRunner(retryCalls), stateLockTimeoutMs: 100 }, 'o/r', 12);
      expect(retryCalls.length).toBeGreaterThan(0);
      expect(rearmed.rearmPendingAt).toBeNull();
      expect(readFleetState(stateDir).prs['o/r#12'].rearmPendingAt).toBeNull();
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (childPid !== null) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      atomicMock.mockImplementation(actualAtomic);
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

  it.skipIf(process.platform !== 'linux')('fleet cleanup preserves the fence after a transient sidecar inspection failure on Windows without procfs', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-inspect-fail-'));
    const stateDir = join(root, 'state');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const childPidFile = join(root, 'gh-child.pid');
    const marker = join(root, 'gh-ran');
    const script = join(bin, 'gh');
    writeFileSync(script, [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
      "try { process.kill(process.ppid, 'SIGKILL'); } catch {}",
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(0); }, 10000);`,
    ].join('\n'));
    chmodSync(script, 0o755);
    const makeRunner = (calls: string[][]): GhRunner => (args) => {
      calls.push(args);
      if (args[0] === 'pr' && args[1] === 'view') {
        return { status: 0, stdout: JSON.stringify({ comments: [] }), stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const initialCalls: string[][] = [];
    const baseCtx: FleetContext = {
      stateDir, gh: makeRunner(initialCalls), settings: { maxRounds: 8 }, now: Date.now(), enabled: true, stateLockTimeoutMs: 100,
    };
    for (let round = 1; round <= 7; round++) {
      recordFleetRound(baseCtx, { repo: 'o/r', pr: 12, round, verdict: 'progress' });
    }
    const digest = createHash('sha256').update('o/r#12').digest('hex').slice(0, 24);
    const pidFile = join(stateDir, 'pr-fleet-locks', `${digest}.lock.child`);

    const oldPath = process.env.PATH;
    const oldDelay = process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS = '3000';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });

    const readdirMock = fsModule.readdirSync as unknown as ReturnType<typeof vi.fn>;
    const actualReaddir = readdirMock.getMockImplementation() as (...args: unknown[]) => unknown;
    const readFileMock = fsModule.readFileSync as unknown as ReturnType<typeof vi.fn>;
    const actualReadFile = readFileMock.getMockImplementation() as (...args: unknown[]) => unknown;
    readdirMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === '/proc') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return actualReaddir(...args);
    });
    let inspectionFailed = false;
    readFileMock.mockImplementation((...args: unknown[]) => {
      if (!inspectionFailed && args[0] === pidFile && existsSync(pidFile)) {
        inspectionFailed = true;
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return actualReadFile(...args);
    });

    let childPid: number | null = null;
    try {
      expect(() => rearmFleetPr({ ...baseCtx, gh: defaultGhRunner, now: Date.now() }, 'o/r', 12)).toThrow();
      expect(inspectionFailed).toBe(true);
      const sidecar = JSON.parse(actualReadFile(pidFile, 'utf8') as string) as { cleanupPending?: boolean };
      expect(sidecar.cleanupPending).toBe(true);
      childPid = Number((actualReadFile(childPidFile, 'utf8') as string).trim());
      expect(isProcessAlive(childPid)).toBe(true);

      readFileMock.mockImplementation(actualReadFile);
      readdirMock.mockImplementation(actualReaddir);
      Object.defineProperty(process, 'platform', originalPlatform);
      delete process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS;

      const blockedCalls: string[][] = [];
      expect(() => rearmFleetPr({ ...baseCtx, gh: makeRunner(blockedCalls), stateLockTimeoutMs: 100 }, 'o/r', 12)).toThrow(/Failed to acquire file lock/);
      expect(blockedCalls).toEqual([]);
      expect(isProcessAlive(childPid)).toBe(true);

      try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
      const deadline = Date.now() + 2000;
      while (isRunning(childPid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(isRunning(childPid)).toBe(false);

      const retryCalls: string[][] = [];
      const rearmed = rearmFleetPr({ ...baseCtx, gh: makeRunner(retryCalls), stateLockTimeoutMs: 100 }, 'o/r', 12);
      expect(retryCalls.length).toBeGreaterThan(0);
      expect(rearmed.rearmPendingAt).toBeNull();
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (childPid !== null) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      readFileMock.mockImplementation(actualReadFile);
      readdirMock.mockImplementation(actualReaddir);
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldDelay === undefined) delete process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS;
      else process.env.OMC_FLEET_GH_DELAY_AFTER_SPAWN_MS = oldDelay;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('releases the effects lock even when cleanup throws, allowing a subsequent rearm', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-fleet-release-retry-'));
    const stateDir = join(root, 'state');
    const calls: string[][] = [];
    const runner: GhRunner = (args) => {
      calls.push(args);
      if (args[0] === 'pr' && args[1] === 'view') {
        return { status: 0, stdout: JSON.stringify({ comments: [] }), stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const baseCtx: FleetContext = {
      stateDir, gh: runner, settings: { maxRounds: 8 }, now: Date.now(), enabled: true, stateLockTimeoutMs: 100,
    };
    for (let round = 1; round <= 7; round++) {
      recordFleetRound(baseCtx, { repo: 'o/r', pr: 12, round, verdict: 'progress' });
    }
    const digest = createHash('sha256').update('o/r#12').digest('hex').slice(0, 24);
    const pidFile = join(stateDir, 'pr-fleet-locks', `${digest}.lock.child`);
    mkdirSync(join(stateDir, 'pr-fleet-locks'), { recursive: true });
    writeFileSync(pidFile, JSON.stringify({ pid: 2147483647, start: 'dead', cleanupPending: false }));

    const rmMock = fsModule.rmSync as unknown as ReturnType<typeof vi.fn>;
    const actualRm = rmMock.getMockImplementation() as (...args: unknown[]) => unknown;
    let failedOnce = false;
    rmMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === pidFile && !failedOnce) {
        failedOnce = true;
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      return actualRm(...args);
    });
    try {
      expect(() => recordFleetRound(baseCtx, { repo: 'o/r', pr: 12, round: 8, verdict: 'progress' })).toThrow();
      rmMock.mockImplementation(actualRm);
      const rearmCalls: string[][] = [];
      const rearmRunner: GhRunner = (args) => {
        rearmCalls.push(args);
        return { status: 0, stdout: '', stderr: '' };
      };
      const rearmed = rearmFleetPr({ ...baseCtx, gh: rearmRunner }, 'o/r', 12);
      expect(rearmCalls.length).toBeGreaterThan(0);
      expect(rearmed.rearmPendingAt).toBeNull();
    } finally {
      rmMock.mockImplementation(actualRm);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('Windows wrapper aborts without running gh when sidecar publication fails, then retries', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-win-publish-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const executed = join(root, 'gh-ran');
    const script = join(bin, 'gh');
    writeFileSync(script, `#!/bin/sh\necho ran > '${executed}'\nprintf ok\n`);
    chmodSync(script, 0o755);
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    try {
      process.env.OMC_FLEET_GH_PID_FILE = join(root, 'p'.repeat(255));
      const failed = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(failed.status).not.toBe(0);
      expect(existsSync(executed)).toBe(false);

      const pidFile = join(root, 'gh.pid');
      process.env.OMC_FLEET_GH_PID_FILE = pidFile;
      const ok = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(ok).toMatchObject({ status: 0, stdout: 'ok' });
      expect(existsSync(executed)).toBe(true);
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number };
      expect(Number.isInteger(recorded.pid)).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('Windows wrapper kills its gh child when post-spawn publication fails, then retries', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-win-childpublish-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const childPidFile = join(root, 'gh-child.pid');
    const marker = join(root, 'gh-ran');
    const script = join(bin, 'gh');
    writeFileSync(script, [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(0); }, 300);`,
    ].join('\n'));
    chmodSync(script, 0o755);
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    const oldFault = process.env.OMC_FLEET_GH_FAIL_AFTER_SPAWN;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = join(root, 'gh.pid');
    process.env.OMC_FLEET_GH_FAIL_AFTER_SPAWN = '1';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    try {
      const failed = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(failed.status).not.toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(existsSync(marker)).toBe(false);
      if (existsSync(childPidFile)) {
        const pid = Number(readFileSync(childPidFile, 'utf8').trim());
        expect(isProcessAlive(pid)).toBe(false);
      }

      delete process.env.OMC_FLEET_GH_FAIL_AFTER_SPAWN;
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
      if (oldFault === undefined) delete process.env.OMC_FLEET_GH_FAIL_AFTER_SPAWN;
      else process.env.OMC_FLEET_GH_FAIL_AFTER_SPAWN = oldFault;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('returns the failure status and stderr from a tracked gh', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-fail-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const script = join(bin, 'gh');
    writeFileSync(script, '#!/bin/sh\necho boom >&2\nexit 3\n');
    chmodSync(script, 0o755);
    const pidFile = join(root, 'gh.pid');
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    try {
      const result = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(result.status).toBe(3);
      expect(result.stderr).toContain('boom');
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number };
      expect(isProcessAlive(recorded.pid)).toBe(false);
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('aborts without running gh when identity publication fails, then retries', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-identity-fail-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const executed = join(root, 'gh-ran');
    const script = join(bin, 'gh');
    writeFileSync(script, `#!/bin/sh\necho ran > '${executed}'\nprintf ok\n`);
    chmodSync(script, 0o755);
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    try {
      // The sidecar filename fits, but the helper's temp filename exceeds NAME_MAX and fails to publish.
      process.env.OMC_FLEET_GH_PID_FILE = join(root, 'p'.repeat(255));
      const failed = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(failed.status).not.toBe(0);
      expect(existsSync(executed)).toBe(false);

      const pidFile = join(root, 'gh.pid');
      process.env.OMC_FLEET_GH_PID_FILE = pidFile;
      const ok = defaultGhRunner(['--version'], { timeoutMs: 2000 });
      expect(ok).toMatchObject({ status: 0, stdout: 'ok' });
      expect(existsSync(executed)).toBe(true);
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number; start: string | null };
      expect(Number.isInteger(recorded.pid)).toBe(true);
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('kills the tracked gh child at the deadline before returning', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-tracked-timeout-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const childPidFile = join(root, 'gh-child.pid');
    const script = join(bin, 'gh');
    writeFileSync(script, `#!/bin/sh\necho $$ > '${childPidFile}'\nexec sleep 30\n`);
    chmodSync(script, 0o755);
    const pidFile = join(root, 'gh.pid');
    const oldPath = process.env.PATH;
    const oldPidFile = process.env.OMC_FLEET_GH_PID_FILE;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    process.env.OMC_FLEET_GH_PID_FILE = pidFile;
    try {
      const started = Date.now();
      const result = defaultGhRunner(['--version'], { timeoutMs: 1000 });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(result.status).not.toBe(0);
      const childPid = Number(readFileSync(childPidFile, 'utf8').trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(isRunning(childPid)).toBe(false);
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number };
      expect(isProcessAlive(recorded.pid)).toBe(false);
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldPidFile === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
      else process.env.OMC_FLEET_GH_PID_FILE = oldPidFile;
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
      expect(isRunning(childPid)).toBe(false);
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number };
      expect(recorded.pid).toBe(childPid);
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
});
