import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CheckResult, runCheckCommand, runChecks } from '../run.js';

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

/** Writes test-results/ and fails while `fail-next` exists next to the repository. */
const REPORTING_CHECK = `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('test-results', { recursive: true });
writeFileSync('test-results/report.txt', 'report\\n');
process.exit(existsSync('../fail-next') ? 1 : 0);
`;

/** Removes local-cache/, an ignored folder that exists only in the copy of the repository it was made in. */
const CLEANING_CHECK = `import { rmSync } from 'node:fs';
rmSync('local-cache', { recursive: true, force: true });
`;

/** Removes local-cache/ like CLEANING_CHECK, and fails while `fail-next` exists next to the repository. */
const CLEANING_FAILING_CHECK = `import { existsSync, rmSync } from 'node:fs';
rmSync('local-cache', { recursive: true, force: true });
process.exit(existsSync('../fail-next') ? 1 : 0);
`;

/** The environment of a git call without variables that point git at another repository. */
function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return env;
}

/** A stand-in for vitest: a related run (one with --changed) fails, the full run passes. */
const FAKE_VITEST = `#!/usr/bin/env node
if (process.argv.includes('--changed')) {
  console.log('Tests 1 failed');
  process.exit(1);
}
process.exit(0);
`;

/** Installs FAKE_VITEST where `npm run` finds the vitest binary: a file for POSIX shells and a cmd shim for Windows. */
function installFakeVitest(dir: string): void {
  const bin = join(dir, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'vitest'), FAKE_VITEST);
  chmodSync(join(bin, 'vitest'), 0o755);
  writeFileSync(join(bin, 'vitest.cmd'), '@node "%~dp0vitest" %*\r\n');
}

/**
 * A repository whose `npm run test` runs `test`, with one changed file. test-results/, local-cache/ and node_modules/ are ignored.
 */
function makeCheckRepo(dir: string, check: string, test = 'node check.mjs'): string {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'check.mjs'), check);
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ private: true, scripts: { test } }, null, 2)}\n`);
  writeFileSync(join(dir, '.gitignore'), 'test-results/\nlocal-cache/\nnode_modules/\n');
  const git = (args: string[]): void => {
    execFileSync('git', args, { cwd: dir, env: cleanGitEnv(), stdio: 'ignore', windowsHide: true });
  };
  git(['init', '-q', '-b', 'main']);
  git(['add', '-A']);
  git(['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 2;\n');
  return dir;
}

async function runTests(dir: string): Promise<CheckResult> {
  return runChecks({ cwd: dir, full: false, fresh: false, timeoutMs: 60_000 }, (): void => undefined);
}

const statusesOf = (result: CheckResult): string[] => result.checks.map((check) => check.status);

describe('runChecks and the pass memory', () => {
  beforeEach(() => {
    vi.stubEnv('OMC_HOME', workspace());
    vi.stubEnv('OMC_CHECK_REUSE', '1');
    vi.stubEnv('npm_config_update_notifier', 'false');
    vi.stubEnv('npm_config_fund', 'false');
    vi.stubEnv('npm_config_audit', 'false');
  });

  it('checks again after a failure, even when the failed run left behind the ignored output of a passed run', async () => {
    const base = workspace();
    const dir = makeCheckRepo(join(base, 'repo'), REPORTING_CHECK);
    expect(statusesOf(await runTests(dir))).toEqual(['passed']);

    // The pass is remembered for the copy that has test-results/. The next run starts without it, fails, and leaves it behind.
    rmSync(join(dir, 'test-results'), { recursive: true, force: true });
    writeFileSync(join(base, 'fail-next'), '');
    expect(statusesOf(await runTests(dir))).toEqual(['failed']);
    expect(existsSync(join(dir, 'test-results'))).toBe(true);

    rmSync(join(base, 'fail-next'));
    expect(statusesOf(await runTests(dir))).toEqual(['passed']);
  }, 120_000);

  it('does not reuse a pass written for a copy with an ignored entry that the run removed', async () => {
    const base = workspace();
    const first = makeCheckRepo(join(base, 'first'), CLEANING_CHECK);
    const second = makeCheckRepo(join(base, 'second'), CLEANING_CHECK);
    mkdirSync(join(first, 'local-cache'));
    writeFileSync(join(first, 'local-cache', 'cache.bin'), 'x\n');
    expect(statusesOf(await runTests(first))).toEqual(['passed']);
    expect(existsSync(join(first, 'local-cache'))).toBe(false);

    // The second copy has the same content and no local-cache: the pass of the first copy does not apply there.
    expect(statusesOf(await runTests(second))).toEqual(['passed']);

    // The first copy still reuses its own pass while its local-cache is there.
    mkdirSync(join(first, 'local-cache'));
    writeFileSync(join(first, 'local-cache', 'cache.bin'), 'x\n');
    expect(statusesOf(await runTests(first))).toEqual(['reused']);
  }, 120_000);

  it('runs the full command when the related run fails, and the full run decides', async () => {
    const dir = join(workspace(), 'repo');
    installFakeVitest(dir);
    makeCheckRepo(dir, '', 'vitest run');
    // The change is measured from main. On main itself the base is the checked-out branch and the whole command runs.
    execFileSync('git', ['checkout', '-q', '-b', 'feature'], { cwd: dir, env: cleanGitEnv(), stdio: 'ignore', windowsHide: true });
    const lines: string[] = [];
    const result = await runChecks(
      { cwd: dir, full: false, fresh: false, timeoutMs: 60_000 },
      (line: string): void => {
        lines.push(line);
      },
    );
    expect(lines).toContain('  tests: the related run failed, so the full command runs');
    expect(result.checks).toMatchObject([{ status: 'passed', scope: 'full' }]);
    expect(result.status).toBe('passed');
  }, 120_000);

  it('checks again after a failure, once the ignored entry that the pass was written with returns', async () => {
    const base = workspace();
    const dir = makeCheckRepo(join(base, 'repo'), CLEANING_FAILING_CHECK);
    // The pass is written for the copy that has local-cache/, which the run removes.
    mkdirSync(join(dir, 'local-cache'));
    writeFileSync(join(dir, 'local-cache', 'cache.bin'), 'x\n');
    expect(statusesOf(await runTests(dir))).toEqual(['passed']);
    expect(existsSync(join(dir, 'local-cache'))).toBe(false);

    // This run starts without local-cache/ and fails: the failure removes the pass written for the copy with it.
    writeFileSync(join(base, 'fail-next'), '');
    expect(statusesOf(await runTests(dir))).toEqual(['failed']);

    // local-cache/ comes back. The failed run left no pass, so the check runs again instead of reusing the old one.
    rmSync(join(base, 'fail-next'));
    mkdirSync(join(dir, 'local-cache'));
    writeFileSync(join(dir, 'local-cache', 'cache.bin'), 'x\n');
    expect(statusesOf(await runTests(dir))).toEqual(['passed']);
  }, 120_000);
});
