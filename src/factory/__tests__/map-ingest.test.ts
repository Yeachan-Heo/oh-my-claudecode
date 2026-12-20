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
import { defaultGhRunner, drainTrackedChild, executePlanActions, loadMapRecords, parseMapRef, planFromMap, renderMapPlan, type GhRunner } from '../map-ingest.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../../platform/index.js';
import * as platform from '../../platform/index.js';
import { WAYFINDER_TASK_AFK_LABEL, WAYFINDER_AWAITING_HUMAN_LABEL, type TicketRecord } from '../map-frontier.js';

const MAP = { repo: 'o/r', number: 46 };

function ghView(overrides: Record<string, unknown>): string {
  return JSON.stringify({ number: 1, state: 'OPEN', labels: [], assignees: [], body: '', parent: null, blockedBy: { nodes: [] }, ...overrides });
}

/** A fake gh that answers `issue list` and `issue view <n>` from fixtures. */
function fakeGh(views: Record<number, string>, listJson: string): GhRunner {
  return (args) => {
    if (args[0] === 'issue' && args[1] === 'list') return { status: 0, stdout: listJson, stderr: '' };
    if (args[0] === 'issue' && args[1] === 'view') {
      const n = Number(args[2]);
      const body = views[n];
      return body ? { status: 0, stdout: body, stderr: '' } : { status: 1, stdout: '', stderr: 'not found' };
    }
    return { status: 1, stdout: '', stderr: 'unsupported' };
  };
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
      expect(isProcessAlive(childPid)).toBe(false);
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

  it.skipIf(process.platform !== 'linux')('drain skips Windows descendant cleanup when the tracked PID is reused', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
    const identitySpy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('ticks:2');
    const root = mkdtempSync(join(tmpdir(), 'gh-drain-reused-'));
    const pidFile = join(root, 'gh.pid');
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(pidFile, JSON.stringify({ pid: unrelated.pid, start: 'ticks:1', token: 'unused-token' }));
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    spawnSyncMock.mockClear();
    try {
      expect(drainTrackedChild(pidFile, 'unused-token', true)).toBe(true);
      expect(spawnSyncMock.mock.calls.some((call) => call[0] === 'powershell')).toBe(false);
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

  it.skipIf(process.platform !== 'linux')('drain reports unconfirmed when the tracked child kill is rejected', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const root = mkdtempSync(join(tmpdir(), 'gh-drain-killfail-'));
    const pidFile = join(root, 'gh.pid');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    writeFileSync(pidFile, JSON.stringify({
      pid: child.pid,
      start: getProcessStartIdentitySync(child.pid!),
      token: 'unused-token',
    }));
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((...args: Parameters<typeof process.kill>) => {
      if (args[1] === 'SIGKILL') throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      return originalKill(...args);
    }) as typeof process.kill);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
    try {
      expect(drainTrackedChild(pidFile, 'unused-token', false)).toBe(false);
      expect(isProcessAlive(child.pid!)).toBe(true);
    } finally {
      killSpy.mockRestore();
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
      expect(isProcessAlive(childPid)).toBe(false);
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
});

describe('parseMapRef', () => {
  it('parses owner/repo#46, bare #46 with fallback, and rejects junk', () => {
    expect(parseMapRef('owner/repo#46')).toEqual({ repo: 'owner/repo', number: 46 });
    expect(parseMapRef('#46', 'o/r')).toEqual({ repo: 'o/r', number: 46 });
    expect(parseMapRef('46', 'o/r')).toEqual({ repo: 'o/r', number: 46 });
    expect(parseMapRef('nonsense')).toBeNull();
    expect(parseMapRef('46')).toBeNull();
  });
});

describe('loadMapRecords', () => {
  it('normalizes labels (strings and objects), native parent, and native blocked-by from gh views', () => {
    const gh = fakeGh(
      {
        46: ghView({ labels: [{ name: 'wayfinder:map' }] }),
        50: ghView({ number: 50, labels: ['wayfinder:research', { name: 'agents' }], parent: { number: 46 }, body: '## Acceptance criteria\n\n- [ ] x' }),
        51: ghView({ number: 51, labels: [{ name: 'wayfinder:grilling' }], parent: { number: 46 }, blockedBy: { nodes: [{ number: 50, state: 'OPEN' }] }, body: 'q' }),
      },
      JSON.stringify([
        { number: 50, state: 'OPEN', labels: [{ name: 'wayfinder:research' }], assignees: [], body: '## Parent\n\n[o/r#46](https://github.com/o/r/issues/46)' },
        { number: 51, state: 'OPEN', labels: [{ name: 'wayfinder:grilling' }], assignees: [], body: '## Parent\n\n[o/r#46](https://github.com/o/r/issues/46)' },
      ]),
    );
    const records = loadMapRecords(MAP, gh);
    const byNumber = new Map(records.map((r) => [r.number, r]));
    expect(byNumber.get(50)?.labels).toEqual(['wayfinder:research', 'agents']);
    expect(byNumber.get(50)?.nativeParent).toBe(46);
    expect(byNumber.get(51)?.nativeBlockedBy).toEqual([50]);
  });

  it('chases body-named blockers so their states resolve', () => {
    const gh = fakeGh(
      {
        46: ghView({}),
        60: ghView({ number: 60, labels: ['wayfinder:research'], parent: { number: 46 }, body: '## Blocked by\n\n- [#61](https://github.com/o/r/issues/61)' }),
        61: ghView({ number: 61, state: 'CLOSED', labels: ['wayfinder:research'] }),
      },
      JSON.stringify([{ number: 60, state: 'OPEN', labels: [{ name: 'wayfinder:research' }], assignees: [], body: '## Parent\n\n[o/r#46](https://github.com/o/r/issues/46)' }]),
    );
    const plan = planFromMap(MAP, loadMapRecords(MAP, gh));
    // #61 CLOSED resolves the block → #60 auto-admitted.
    expect(plan.planned.filter((t) => t.gateClass === 'auto').map((t) => t.number)).toEqual([60]);
  });

  it('survives unreadable tracker output without throwing (safe direction downstream)', () => {
    const gh: GhRunner = () => ({ status: 1, stdout: '', stderr: 'boom' });
    expect(() => loadMapRecords(MAP, gh)).not.toThrow();
    const plan = planFromMap(MAP, loadMapRecords(MAP, gh));
    expect(plan.planned).toEqual([]);
  });
});

describe('planFromMap + renderMapPlan', () => {
  const records: TicketRecord[] = [
    { number: 46, state: 'OPEN', labels: ['wayfinder:map'], assignees: 0, body: '' },
    { number: 70, state: 'OPEN', labels: ['wayfinder:research'], assignees: 0, body: '## Parent\n\n[o/r#46](https://github.com/o/r/issues/46)\n\n## Acceptance criteria\n\n- [ ] done', nativeParent: 46 },
    { number: 71, state: 'OPEN', labels: ['wayfinder:task', WAYFINDER_TASK_AFK_LABEL], assignees: 0, body: '## Parent\n\n[o/r#46](https://github.com/o/r/issues/46)\n\nquestion, no criteria', nativeParent: 46 },
    { number: 72, state: 'OPEN', labels: ['wayfinder:grilling', WAYFINDER_AWAITING_HUMAN_LABEL], assignees: 0, body: '## Parent\n\n[o/r#46](https://github.com/o/r/issues/46)\n\nquestion', nativeParent: 46 },
    { number: 73, state: 'OPEN', labels: ['wayfinder:research'], assignees: 0, body: '## Parent\n\n[o/r#46](https://github.com/o/r/issues/46)\n\n## Blocked by\n\n[the design ticket](https://github.com/o/r/issues/not-a-number)', nativeParent: 46 },
  ];

  it('classifies ingest-with-criteria, draft-then-stop, human-routed, and malformed-edge tickets', () => {
    const plan = planFromMap(MAP, records);
    const byNumber = new Map(plan.planned.map((t) => [t.number, t]));
    expect(byNumber.get(70)).toMatchObject({ gateClass: 'auto', disposition: 'ingest-with-criteria' });
    expect(byNumber.get(71)).toMatchObject({ gateClass: 'auto', disposition: 'draft-criteria-then-stop' });
    expect(byNumber.get(72)).toMatchObject({ gateClass: 'human', awaitingHuman: true });
    expect(byNumber.get(73)).toMatchObject({ gateClass: 'human', malformedEdge: true });
    expect(plan.frontier.malformedEdges).toEqual([73]);
  });

  it('renders the split with the no-write statement and the malformed edge section', () => {
    const text = renderMapPlan(planFromMap(MAP, records));
    expect(text).toContain('dry run, nothing written');
    expect(text).toContain('auto-executable (2)');
    expect(text).toContain('#70 — ingest-with-criteria');
    expect(text).toContain('#71 — draft-criteria-then-stop');
    expect(text).toContain('#72 — already awaiting human');
    expect(text).toContain('#73');
    expect(text).toContain('malformed edges (safe direction');
  });
});
describe('executePlanActions (ticket #54)', () => {
  const records: TicketRecord[] = [
    { number: 46, state: 'OPEN', labels: ['wayfinder:map'], assignees: 0, body: '' },
    { number: 80, state: 'OPEN', labels: ['wayfinder:research'], assignees: 0, nativeParent: 46, body: '## Parent\n\n[o/r#46](https://github.com/o/r/issues/46)\n\n## Acceptance criteria\n\n- [ ] done' },
    { number: 81, state: 'OPEN', labels: ['wayfinder:task', WAYFINDER_TASK_AFK_LABEL], assignees: 0, nativeParent: 46, body: '## Parent\n\n[o/r#46](https://github.com/o/r/issues/46)\n\n## Question\n\nShould the widget invert itself?' },
    { number: 82, state: 'OPEN', labels: ['wayfinder:grilling'], assignees: 0, nativeParent: 46, body: '## Parent\n\n[o/r#46](https://github.com/o/r/issues/46)\n\n## Question\n\nWhich way?' },
  ];
  const provenance = { sessionId: 'sess-1', mode: 'afk' as const, at: '2026-10-01T00:00:00.000Z' };

  function harness() {
    const calls: string[][] = [];
    const comments: Array<{ ticket: number; body: string }> = [];
    const gh: GhRunner = (args) => {
      calls.push(args);
      if (args[0] === 'issue' && args[1] === 'list') return { status: 0, stdout: JSON.stringify(records.map((r) => ({ number: r.number, state: r.state, labels: r.labels.map((name) => ({ name })), assignees: [], body: r.body }))), stderr: '' };
      if (args[0] === 'issue' && args[1] === 'view') {
        const n = Number(args[2]);
        const rec = records.find((r) => r.number === n);
        return rec ? { status: 0, stdout: JSON.stringify({ ...rec, labels: rec.labels.map((name) => ({ name })), parent: null, blockedBy: { nodes: [] } }), stderr: '' } : { status: 1, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const comment = (_ref: { repo: string; number: number }, ticket: number, body: string) => {
      comments.push({ ticket, body });
      return 0;
    };
    return { calls, comments, gh, comment };
  }

  it('claims a criteria-carrying auto ticket with provenance and routes the human gate without claiming it', () => {
    const h = harness();
    const outcomes = executePlanActions(planFromMap(MAP, records), { provenance, gh: h.gh, comment: h.comment });
    const byTicket = new Map(outcomes.map((o) => [o.ticket, o.action]));
    expect(byTicket.get(80)).toBe('claimed');
    expect(byTicket.get(82)).toBe('routed-to-human');
    const claimCalls = h.calls.filter((c) => c[1] === 'edit' && c.includes('--add-assignee'));
    // 80 (criteria) and 81 (drafted, held during the human's edit) are claimed;
    // the human gate 82 is never claimed.
    expect(claimCalls.map((c) => c[2])).toEqual(['80', '81']);
    const provenanceComment = h.comments.find((c) => c.ticket === 80);
    expect(provenanceComment?.body).toContain('sess-1');
    expect(provenanceComment?.body).toContain('mode: afk');
    // The grilling gate is labelled + routed, never claimed.
    const gateLabel = h.calls.find((c) => c[1] === 'edit' && c.includes('--add-label') && c[2] === '82');
    expect(gateLabel).toBeDefined();
    expect(h.comments.some((c) => c.ticket === 82 && c.body.includes('human gate'))).toBe(true);
  });

  it('drafts criteria for a criteria-less ticket and stops before further tickets', () => {
    const h = harness();
    const outcomes = executePlanActions(planFromMap(MAP, records), { provenance, gh: h.gh, comment: h.comment });
    const draft = outcomes.find((o) => o.ticket === 81);
    expect(draft?.action).toBe('drafted-then-stopped');
    expect(draft?.detail).toContain('human acceptance required');
    const draftComment = h.comments.find((c) => c.ticket === 81 && c.body.includes('EDIT AND ACCEPT'));
    expect(draftComment?.body).toContain('Should the widget invert itself?');
    expect(draftComment?.body).toContain('evidence a reviewer can check');
    // The stop happened: nothing after the draft ticket was claimed.
    const claimCalls = h.calls.filter((c) => c[1] === 'edit' && c.includes('--add-assignee'));
    expect(claimCalls.map((c) => c[2])).not.toContain('82');
  });

  it('skips an already-surfaced gate and reports a failed claim instead of pretending', () => {
    const alreadySurfaced = records.map((r) => (r.number === 82 ? { ...r, labels: [...r.labels, WAYFINDER_AWAITING_HUMAN_LABEL] } : r));
    const h1 = harness();
    const outcomes = executePlanActions(planFromMap(MAP, alreadySurfaced), { provenance, gh: h1.gh, comment: h1.comment });
    expect(outcomes.find((o) => o.ticket === 82)?.action).toBe('skipped');

    const h2 = harness();
    const failing: GhRunner = (args) => {
      if (args[1] === 'edit' && args.includes('--add-assignee')) return { status: 1, stdout: '', stderr: 'denied' };
      return h2.gh(args);
    };
    const outcomes2 = executePlanActions(planFromMap(MAP, records), { provenance, gh: failing, comment: h2.comment });
    expect(outcomes2.find((o) => o.ticket === 80)).toMatchObject({ action: 'skipped' });
    expect(outcomes2.find((o) => o.ticket === 80)?.detail).toContain('claim failed');
  });
});
