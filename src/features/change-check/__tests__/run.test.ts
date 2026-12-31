import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runCheckCommand, runChecks } from '../run.js';

const bases: string[] = [];

function workspace(): string {
  const base = mkdtempSync(join(tmpdir(), 'change-check-run-'));
  bases.push(base);
  return base;
}

beforeAll(() => {
  // The logs and the pass records go to a directory of this test, not to the user's state.
  vi.stubEnv('OMC_HOME', workspace());
});

afterAll(() => {
  vi.unstubAllEnvs();
  for (const base of bases) rmSync(base, { recursive: true, force: true });
});

describe('runCheckCommand', () => {
  it('returns the exit code and keeps the output in the log', async () => {
    const run = await runCheckCommand(
      [process.execPath, '-e', "console.log('hello from check'); process.exit(0)"],
      workspace(),
      60_000,
    );
    expect(run.error).toBeNull();
    expect(run.timedOut).toBe(false);
    expect(run.exitCode).toBe(0);
    expect(readFileSync(run.log, 'utf8')).toContain('hello from check');
  });

  it('returns the exit code of a failing command', async () => {
    const run = await runCheckCommand([process.execPath, '-e', 'process.exit(3)'], workspace(), 60_000);
    expect(run.error).toBeNull();
    expect(run.exitCode).toBe(3);
  });

  it('reports a program that cannot start', async () => {
    const run = await runCheckCommand(['omc-missing-program-for-test'], workspace(), 60_000);
    expect(run.exitCode).toBeNull();
    expect(run.error).toBe('could not start: omc-missing-program-for-test');
  });

  it('stops a command that exceeds its time limit', async () => {
    const run = await runCheckCommand([process.execPath, '-e', 'setTimeout(() => {}, 60_000)'], workspace(), 300);
    expect(run.timedOut).toBe(true);
    // On Windows taskkill without /F does not end a console process, so the forced kill ends it with exit code 1, not by a signal.
    if (process.platform !== 'win32') expect(run.exitCode).toBeNull();
    expect(run.durationMs).toBeLessThan(30_000);
  });
});

describe('runChecks', () => {
  it('stops with the usage exit code outside a repository', async () => {
    const lines: string[] = [];
    const result = await runChecks(
      { cwd: workspace(), full: false, fresh: false, timeoutMs: 60_000 },
      (line: string): void => {
        lines.push(line);
      },
    );
    expect(result.status).toBe('usage');
    expect(result.exitCode).toBe(2);
    expect(result.checks).toHaveLength(0);
    expect(lines).toHaveLength(1);
  });
});
