import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: vi.fn(), execFileSync: vi.fn() };
});

import { execFile, execFileSync } from 'child_process';
import { runTscDiagnostics } from '../tsc-runner.js';

const execFileMock = vi.mocked(execFile);
const execFileSyncMock = vi.mocked(execFileSync);
const originalPlatform = process.platform;
const originalComspec = process.env.COMSPEC;
const fixtures: string[] = [];

type ExecCallback = (error: Error | null, stdout?: string, stderr?: string) => void;
type ExecOutcome = { error?: Error | null; stdout?: string; stderr?: string };

function mockExec(handler: (file: string) => ExecOutcome): void {
  execFileMock.mockImplementation(((
    file: string,
    _args: string[],
    _options: Record<string, unknown>,
    callback: ExecCallback,
  ) => {
    const outcome = handler(file);
    callback(outcome.error ?? null, outcome.stdout ?? '', outcome.stderr ?? '');
  }) as unknown as typeof execFile);
}

function project(withLocalTypescript: boolean): string {
  const directory = mkdtempSync(join(tmpdir(), 'omc-tsc-resolution-'));
  fixtures.push(directory);
  writeFileSync(join(directory, 'tsconfig.json'), '{}');
  if (withLocalTypescript) {
    mkdirSync(join(directory, 'node_modules', 'typescript', 'bin'), { recursive: true });
    writeFileSync(join(directory, 'node_modules', 'typescript', 'package.json'), '{"name":"typescript","version":"5.9.3"}');
    writeFileSync(join(directory, 'node_modules', 'typescript', 'bin', 'tsc'), '');
  }
  return directory;
}

function spawnError(code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`spawnSync tsc ${code}`), { code, stdout: '', stderr: '', ...extra });
}

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

beforeEach(() => {
  execFileMock.mockReset();
  execFileSyncMock.mockReset();
});

afterEach(() => {
  setPlatform(originalPlatform);
  if (originalComspec === undefined) delete process.env.COMSPEC;
  else process.env.COMSPEC = originalComspec;
  for (const directory of fixtures.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('tsc executable resolution', () => {
  it('runs the project-local TypeScript with node on win32, where a bare `tsc` (tsc.cmd) cannot be spawned', async () => {
    setPlatform('win32');
    const directory = project(true);
    // Node cannot spawn the tsc.cmd shim without a shell, so a bare `tsc` is ENOENT on win32.
    mockExec((file) => (file === 'tsc' ? { error: spawnError('ENOENT') } : {}));

    const result = await runTscDiagnostics(directory);

    expect(result).toMatchObject({ success: true, errorCount: 0 });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args, options] = execFileMock.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(file).toBe(process.execPath);
    expect(args).toEqual([join(directory, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '--pretty', 'false']);
    expect(options).toMatchObject({ cwd: directory, windowsHide: true });
    expect(options).not.toHaveProperty('shell');
  });

  it('runs the project-local TypeScript with node on POSIX even when tsc is not on PATH', async () => {
    setPlatform('linux');
    const directory = project(true);
    mockExec((file) => (file === 'tsc' ? { error: spawnError('ENOENT') } : {}));

    expect(await runTscDiagnostics(directory)).toMatchObject({ success: true, errorCount: 0 });
    expect(execFileMock.mock.calls[0][0]).toBe(process.execPath);
  });

  it('falls back to a PATH tsc through cmd.exe with a fixed command line on win32', async () => {
    setPlatform('win32');
    process.env.COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
    const directory = project(false);
    mockExec(() => ({}));

    expect(await runTscDiagnostics(directory)).toMatchObject({ success: true, errorCount: 0 });
    expect(execFileMock.mock.calls[0].slice(0, 2)).toEqual(['where.exe', ['tsc']]);
    const [file, args, options] = execFileMock.mock.calls[1] as unknown as [string, string[], Record<string, unknown>];
    expect(file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(args).toEqual(['/d', '/s', '/c', 'tsc --noEmit --pretty false']);
    expect(options).toMatchObject({ cwd: directory, windowsVerbatimArguments: true });
  });

  it('reports tsc not found (not a clean project) when tsc is not on PATH on win32', async () => {
    setPlatform('win32');
    const directory = project(false);
    mockExec((file) => {
      // where.exe exits 1 when nothing matches; cmd.exe would also exit 1, indistinguishable from a type error.
      if (file === 'where.exe') {
        return { error: Object.assign(new Error('Command failed: where.exe tsc'), { status: 1 }) };
      }
      throw new Error(`unexpected spawn: ${String(file)}`);
    });

    const result = await runTscDiagnostics(directory);

    expect(result.success).toBe(false);
    expect(result.errorCount).toBe(1);
    expect(result.error).toContain('tsc not found');
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it('reports tsc not found when no local TypeScript exists and tsc is not on PATH on POSIX', async () => {
    setPlatform('linux');
    const directory = project(false);
    mockExec(() => ({ error: spawnError('ENOENT') }));

    const result = await runTscDiagnostics(directory);

    expect(result.success).toBe(false);
    expect(result.errorCount).toBe(1);
    expect(result.error).toContain('tsc not found');
    expect(result.error).toContain('ENOENT');
  });

  it('still parses file-position diagnostics from the local compiler', async () => {
    setPlatform('win32');
    const directory = project(true);
    mockExec(() => ({
      error: Object.assign(new Error('Command failed'), {
        status: 2,
        stdout: "input.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.\n",
        stderr: '',
      }),
    }));

    const result = await runTscDiagnostics(directory);

    expect(result.success).toBe(false);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ file: 'input.ts', line: 1, column: 7, code: 'TS2322' }),
    ]);
  });

  it('runs the compiler without blocking the event loop', async () => {
    setPlatform('linux');
    const directory = project(true);
    execFileMock.mockImplementation(((_file: string, _args: string[], _options: Record<string, unknown>, callback: ExecCallback) => {
      setTimeout(() => callback(null, '', ''), 30);
    }) as unknown as typeof execFile);

    const pending = runTscDiagnostics(directory);
    let timerFired = false;
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        timerFired = true;
        resolve();
      }, 5);
    });

    expect(timerFired).toBe(true);
    await expect(pending).resolves.toMatchObject({ success: true, errorCount: 0 });
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });
});
