/**
 * `omc check` end to end, in temporary git repositories. The test command is a fake `jest` in node_modules/.bin, so a
 * change gets the related run that a Jest repository gets; no real test runner decides an outcome. Each run of the test program is counted in a file outside the repository, and the stored
 * passes live under a temporary OMC_HOME. The two-process and SIGINT cases start `omc check` in a child process that loads
 * the TypeScript sources through tsx, a dependency of the repository.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckResult } from '../../features/change-check/index.js';
import { writePass } from '../../features/change-check/pass-store.js';
import { registerCheckCommand } from '../commands/change-check.js';

const ORCA_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const RUN_MODULE = pathToFileURL(join(ORCA_ROOT, 'src', 'features', 'change-check', 'run.ts')).href;
/** Time limit of a test that runs `omc check` several times; each run starts npm. */
const MANY_RUNS_MS = 90_000;
const DEFAULT_SCRIPTS = { test: 'jest', typecheck: 'node scripts/check-types.mjs' };

/**
 * The next lock attempt of a run calls `beforeLock` with the key of its lock. The attempt takes the lock as another run would,
 * so `beforeLock` runs while the lock is held and the run is on its way to it.
 */
const lockHook = vi.hoisted(() => ({ beforeLock: null as ((key: string) => void) | null }));

vi.mock('../../lib/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/file-lock.js')>();
  return {
    ...actual,
    acquireFileLock: async (lockPath: string, opts?: Parameters<typeof actual.acquireFileLock>[1]) => {
      const beforeLock = lockHook.beforeLock;
      if (beforeLock === null) return actual.acquireFileLock(lockPath, opts);
      lockHook.beforeLock = null;
      const holder = await actual.acquireFileLock(lockPath);
      if (holder === null) throw new Error(`the lock ${lockPath} is held before the test takes it`);
      beforeLock(basename(lockPath, '.lock'));
      actual.releaseFileLock(holder);
      return actual.acquireFileLock(lockPath, opts);
    },
  };
});

/**
 * The fake jest: counts its run, fails on demand, and prints a Tests line like Jest does. Each switch is a marker file in
 * FIXTURE_DIR, outside the repository, so every run sees the same environment. With `--changedSince=` and the `no-related`
 * marker it prints nothing, as a Jest run finds no related test. The `hold` marker keeps a run going until `release` exists.
 */
const TEST_PROGRAM = [
  "import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
  "import { spawn } from 'node:child_process';",
  "import { join } from 'node:path';",
  '',
  'const env = process.env;',
  'const marked = (name) => existsSync(join(env.FIXTURE_DIR, name));',
  "appendFileSync(env.FIXTURE_COUNTER, 'run\\n');",
  "if (marked('ignored-out')) {",
  "  mkdirSync('out-ignored', { recursive: true });",
  "  writeFileSync('out-ignored/out.js', 'x\\n');",
  '}',
  "if (marked('write-env')) writeFileSync('.env', 'RUN=1\\n');",
  "if (marked('hold')) while (!marked('release')) await new Promise((resolve) => setTimeout(resolve, 25));",
  "if (marked('slow')) {",
  '  // A grandchild in the same process group: a stop has to end it as well.',
  "  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
  "  writeFileSync(join(env.FIXTURE_DIR, 'slow.pid'), String(grandchild.pid) + '\\n');",
  '  setInterval(() => {}, 1000);',
  "} else if (marked('no-related') && process.argv.some((arg) => arg.startsWith('--changedSince='))) {",
  '  // Prints no Tests line: the related run reports that no related test ran.',
  "} else if (marked('fail') || readFileSync('src/a.ts', 'utf8').includes('BROKEN')) {",
  "  console.log('Tests  1 failed (1)');",
  '  process.exitCode = 1;',
  '} else {',
  "  if (marked('mutate')) appendFileSync('src/a.ts', 'export const mutated = true;\\n');",
  "  console.log('Tests  1 passed (1)');",
  '}',
  '',
].join('\n');

/** The typecheck command: fails when src/a.ts contains BAD. */
const TYPECHECK_PROGRAM = [
  "import { readFileSync } from 'node:fs';",
  '',
  "if (readFileSync('src/a.ts', 'utf8').includes('BAD')) {",
  "  console.log('src/a.ts: error: BAD is not a type');",
  '  process.exitCode = 1;',
  '}',
  '',
].join('\n');

interface CheckRun {
  exitCode: number;
  /** Every line printed, including the error output. */
  lines: string[];
  json: CheckResult | null;
}

let sandbox = '';

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'omc-check-command-'));
  vi.stubEnv('OMC_HOME', join(sandbox, 'omc'));
  vi.stubEnv('OMC_CHECK_REUSE', '1');
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(sandbox, 'claude'));
  // The markers and the counter are files in the sandbox, outside the repository: the environment is the same in every run.
  vi.stubEnv('FIXTURE_DIR', sandbox);
  vi.stubEnv('FIXTURE_COUNTER', join(sandbox, 'runs.txt'));
  vi.stubEnv('npm_config_update_notifier', 'false');
  vi.stubEnv('npm_config_fund', 'false');
  vi.stubEnv('npm_config_audit', 'false');
});

afterEach(() => {
  lockHook.beforeLock = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(sandbox, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'user.name=omc test', '-c', 'user.email=test@omc.invalid', '-c', 'commit.gpgSign=false', ...args], {
    cwd,
    stdio: 'pipe',
  });
}

function commit(dir: string, message: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
}

function writeRepoFile(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

/** The launchers of the fake jest in node_modules/.bin: a POSIX script and a Windows .cmd file, both run TEST_PROGRAM. */
const FAKE_JEST_POSIX = ['#!/bin/sh', 'exec node "$(dirname "$0")/../fake-jest/index.mjs" "$@"', ''].join('\n');
const FAKE_JEST_CMD = ['@ECHO off', 'node "%~dp0\\..\\fake-jest\\index.mjs" %*', ''].join('\r\n');

/** Writes the fake jest that `npm run test` finds through node_modules/.bin, as an installed Jest would be. */
function writeFakeJest(dir: string): void {
  writeRepoFile(dir, 'node_modules/fake-jest/index.mjs', TEST_PROGRAM);
  writeRepoFile(dir, 'node_modules/.bin/jest', FAKE_JEST_POSIX);
  chmodSync(join(dir, 'node_modules', '.bin', 'jest'), 0o755);
  writeRepoFile(dir, 'node_modules/.bin/jest.cmd', FAKE_JEST_CMD);
}

/** A repository on `main` with one commit. `scripts: null` gives a repository without a package.json. */
function makeRepo(scripts: Record<string, string> | null = DEFAULT_SCRIPTS): string {
  const dir = join(sandbox, 'repo');
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  if (scripts !== null) {
    writeRepoFile(dir, 'package.json', `${JSON.stringify({ name: 'fixture', private: true, scripts }, null, 2)}\n`);
    writeRepoFile(dir, 'scripts/check-types.mjs', TYPECHECK_PROGRAM);
    writeFakeJest(dir);
  }
  writeRepoFile(dir, '.gitignore', 'node_modules/\n.env\nout-ignored/\n');
  writeRepoFile(dir, 'src/a.ts', 'export const a = 1;\n');
  writeRepoFile(dir, 'README.md', '# fixture\n');
  commit(dir, 'init');
  return dir;
}

/** Moves the repository to a branch made from `main`, so the change is measured against `main`. */
function onFeature(dir: string): void {
  git(dir, ['checkout', '-q', '-b', 'feature']);
}

/** How many times the test command has run. */
function runCount(): number {
  const file = join(sandbox, 'runs.txt');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line !== '').length : 0;
}

/** Turns a switch of the fake jest on or off: its marker is a file in the sandbox, outside the repository. */
function mark(name: string, on = true): void {
  const file = join(sandbox, name);
  if (on) writeFileSync(file, '');
  else rmSync(file, { force: true });
}

/** Runs `omc check` through the registered command, with `dir` as the working directory. */
async function omcCheck(dir: string, args: string[] = []): Promise<CheckRun> {
  const lines: string[] = [];
  const capture = (...parts: unknown[]): void => {
    lines.push(parts.map(String).join(' '));
  };
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  process.exitCode = undefined;
  try {
    const program = new Command();
    registerCheckCommand(program);
    await program.parseAsync(['node', 'omc', 'check', ...args], { from: 'node' });
    return {
      exitCode: process.exitCode ?? 0,
      lines,
      json: args.includes('--json') ? (JSON.parse(lines.join('\n')) as CheckResult) : null,
    };
  } finally {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  }
}

function text(run: CheckRun): string {
  return run.lines.join('\n');
}

/** Runs `omc check` in a child process with the TypeScript sources loaded through tsx. */
function startCheckProcess(dir: string): ChildProcess {
  const script = join(sandbox, 'check-process.mjs');
  if (!existsSync(script)) {
    writeFileSync(
      script,
      [
        'const { runChecks } = await import(process.env.OMC_CHECK_RUN_URL);',
        'const result = await runChecks(',
        '  { cwd: process.env.OMC_CHECK_CWD, full: false, fresh: false, timeoutMs: 1800000 },',
        '  (line) => console.log(line),',
        ');',
        'process.exitCode = result.exitCode;',
        '',
      ].join('\n'),
    );
  }
  return spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: ORCA_ROOT,
    env: { ...process.env, OMC_CHECK_RUN_URL: RUN_MODULE, OMC_CHECK_CWD: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function finished(child: ChildProcess): Promise<{ code: number | null; out: string }> {
  return new Promise((resolvePromise) => {
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.on('close', (code) => resolvePromise({ code, out }));
  });
}

async function waitFor(ready: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
}

/** The pid a slow command wrote, or null while the file is missing or incomplete. */
function readPid(file: string): number | null {
  if (!existsSync(file)) return null;
  const content = readFileSync(file, 'utf8');
  return content.endsWith('\n') ? Number(content.trim()) : null;
}

/** True while the process exists and is not a zombie. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'linux') return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.charAt(stat.lastIndexOf(')') + 2) !== 'Z';
  } catch {
    return false;
  }
}

describe('omc check: reuse of passes', () => {
  it(
    'runs the related test command once and reuses the pass for the same tree',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');

      const first = await omcCheck(dir);
      expect(first.exitCode).toBe(0);
      expect(runCount()).toBe(1);
      expect(text(first)).toMatch(/^  tests\s+passed\s/m);

      const second = await omcCheck(dir);
      expect(second.exitCode).toBe(0);
      expect(runCount()).toBe(1);
      expect(text(second)).toMatch(/^  tests\s+reused\s/m);
    },
    MANY_RUNS_MS,
  );

  it(
    'keeps the pass after a commit of the same content',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      await omcCheck(dir);
      expect(runCount()).toBe(1);

      commit(dir, 'same content');
      const after = await omcCheck(dir);
      expect(after.exitCode).toBe(0);
      expect(runCount()).toBe(1);
      expect(text(after)).toMatch(/^  tests\s+reused\s/m);
    },
    MANY_RUNS_MS,
  );

  it(
    'runs again after a change to the file',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      await omcCheck(dir);
      expect(runCount()).toBe(1);

      writeRepoFile(dir, 'src/a.ts', 'export const a = 3;\n');
      const changed = await omcCheck(dir);
      expect(changed.exitCode).toBe(0);
      expect(runCount()).toBe(2);
      expect(text(changed)).toMatch(/^  tests\s+passed\s/m);
    },
    MANY_RUNS_MS,
  );

  it(
    '--fresh runs the command again and still records the pass',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      await omcCheck(dir);
      expect(runCount()).toBe(1);

      const fresh = await omcCheck(dir, ['--fresh']);
      expect(fresh.exitCode).toBe(0);
      expect(runCount()).toBe(2);

      const reused = await omcCheck(dir);
      expect(reused.exitCode).toBe(0);
      expect(runCount()).toBe(2);
      expect(text(reused)).toMatch(/^  tests\s+reused\s/m);
    },
    MANY_RUNS_MS,
  );

  it(
    'two processes at the same time run the test command once',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');

      const [first, second] = await Promise.all([finished(startCheckProcess(dir)), finished(startCheckProcess(dir))]);

      expect(first.code).toBe(0);
      expect(second.code).toBe(0);
      expect(runCount()).toBe(1);
      const outputs = [first.out, second.out];
      expect(outputs.filter((out) => /^  tests\s+passed\s/m.test(out))).toHaveLength(1);
      expect(outputs.filter((out) => /^  tests\s+reused\s/m.test(out))).toHaveLength(1);
    },
    MANY_RUNS_MS,
  );

  it(
    'runs the full command after a related run, and only that command is remembered',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      await omcCheck(dir);
      expect(runCount()).toBe(1);

      const full = await omcCheck(dir, ['--full']);
      expect(full.exitCode).toBe(0);
      expect(runCount()).toBe(2);
      expect(text(full)).toMatch(/^  tests\s+passed\s+[\d.]+ s\s+npm run test$/m);
    },
    MANY_RUNS_MS,
  );

  it(
    'a change that no related test covers runs the full command and records nothing for the related run',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      mark('no-related');

      const first = await omcCheck(dir);
      expect(first.exitCode).toBe(0);
      expect(text(first)).toContain('  tests: no related test ran, so the full command runs');
      expect(runCount()).toBe(2);

      // Nothing was remembered, so the same tree runs both commands again.
      const second = await omcCheck(dir);
      expect(second.exitCode).toBe(0);
      expect(runCount()).toBe(4);
    },
    MANY_RUNS_MS,
  );
});

describe('omc check: reuse of passes with inputs outside the tree', () => {
  it(
    'a change to an .env file during the run is not remembered',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      mark('write-env');

      const first = await omcCheck(dir);
      expect(first.exitCode).toBe(0);
      expect(runCount()).toBe(1);

      // The .env file the first run wrote is an input of the second run, which changes nothing and is remembered.
      mark('write-env', false);
      const second = await omcCheck(dir);
      expect(second.exitCode).toBe(0);
      expect(runCount()).toBe(2);
      expect(text(second)).not.toMatch(/^  tests\s+reused\s/m);

      const third = await omcCheck(dir);
      expect(third.exitCode).toBe(0);
      expect(runCount()).toBe(2);
      expect(text(third)).toMatch(/^  tests\s+reused\s/m);
    },
    MANY_RUNS_MS,
  );
  it(
    'a pass is keyed by the ignored entries the run leaves, so the next run of the same tree reuses it',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      mark('ignored-out');

      const first = await omcCheck(dir);
      expect(first.exitCode).toBe(0);
      expect(runCount()).toBe(1);

      // The run left out-ignored/, an ignored entry that is not a cache: the key of the next run includes it.
      mark('ignored-out', false);
      const second = await omcCheck(dir);
      expect(second.exitCode).toBe(0);
      expect(runCount()).toBe(1);
      expect(text(second)).toMatch(/^  tests\s+reused\s/m);
    },
    MANY_RUNS_MS,
  );

  it(
    'a change to the tree while a run waits for the lock is not reused for the tree the run started from',
    async () => {
      const dir = makeRepo({ test: 'jest' });
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      lockHook.beforeLock = (key) => {
        // Another run passed on this tree and wrote its pass under the key of the waiting run; then the tree changed.
        writePass(key, 1);
        writeRepoFile(dir, 'src/a.ts', 'export const a = 3;\n');
      };

      const run = await omcCheck(dir);

      // The waiting run takes the lock on the new tree: the pass of the old tree is not its pass.
      expect(run.exitCode).toBe(0);
      expect(text(run)).toMatch(/^  tests\s+passed\s/m);
      expect(text(run)).not.toMatch(/^  tests\s+reused\s/m);
      expect(runCount()).toBe(1);
    },
    MANY_RUNS_MS,
  );
});

describe('omc check: outcomes', () => {
  it(
    'a repository with only main fails a broken test after a commit',
    async () => {
      const dir = makeRepo();
      writeRepoFile(dir, 'src/a.ts', 'export const a = 1; // BROKEN\n');
      commit(dir, 'break the test');

      const run = await omcCheck(dir);
      expect(run.exitCode).toBe(1);
      expect(text(run)).toMatch(/^  tests\s+failed\s/m);
      expect(text(run)).toMatch(/^  log: .+\.log$/m);
      expect(text(run)).toContain('omc check: failed.');
    },
    MANY_RUNS_MS,
  );

  it(
    'a repository with only main fails when the typecheck finds BAD after a commit',
    async () => {
      const dir = makeRepo();
      writeRepoFile(dir, 'src/a.ts', 'export const a = 1; // BAD\n');
      commit(dir, 'add BAD');

      const run = await omcCheck(dir);
      expect(run.exitCode).toBe(1);
      expect(text(run)).toMatch(/^  types\s+failed\s/m);
      expect(text(run)).toMatch(/^  tests\s+passed\s/m);
    },
    MANY_RUNS_MS,
  );

  it(
    'a failing command runs every time and its failure is not remembered',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      mark('fail');

      const first = await omcCheck(dir);
      expect(first.exitCode).toBe(1);
      // The related run fails, so the full command runs as well: each failing check counts two runs.
      expect(runCount()).toBe(2);

      const second = await omcCheck(dir);
      expect(second.exitCode).toBe(1);
      expect(runCount()).toBe(4);
      expect(text(second)).toMatch(/^  tests\s+failed\s/m);
    },
    MANY_RUNS_MS,
  );

  it(
    'a failure removes the pass that was remembered for the same tree',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      await omcCheck(dir);
      expect(runCount()).toBe(1);

      // --fresh runs the command although the pass is there; the run fails on the tree the pass was recorded for.
      mark('fail');
      const failed = await omcCheck(dir, ['--fresh']);
      expect(failed.exitCode).toBe(1);
      expect(runCount()).toBe(3);

      mark('fail', false);
      const after = await omcCheck(dir);
      expect(after.exitCode).toBe(0);
      expect(runCount()).toBe(4);
      expect(text(after)).not.toMatch(/^  tests\s+reused\s/m);
    },
    MANY_RUNS_MS,
  );

  it(
    'a failure that leaves an ignored .env file removes the pass of the state it started from',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      await omcCheck(dir);
      expect(runCount()).toBe(1);

      // The failing run writes .env, an ignored file that the keys of the pass read: the pass is removed all the same.
      mark('fail');
      mark('write-env');
      const failed = await omcCheck(dir, ['--fresh']);
      expect(failed.exitCode).toBe(1);
      expect(runCount()).toBe(3);
      expect(existsSync(join(dir, '.env'))).toBe(true);

      // Back to the state that the pass was recorded for: nothing may be reused.
      rmSync(join(dir, '.env'));
      mark('fail', false);
      mark('write-env', false);
      const after = await omcCheck(dir);
      expect(after.exitCode).toBe(0);
      expect(runCount()).toBe(4);
      expect(text(after)).not.toMatch(/^  tests\s+reused\s/m);
    },
    MANY_RUNS_MS,
  );

  it(
    'a command that changes a tracked file is not remembered',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      mark('mutate');

      const first = await omcCheck(dir);
      expect(first.exitCode).toBe(0);
      expect(runCount()).toBe(1);

      // Back to the tree the run started from: a pass recorded under it would be reused now.
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      mark('mutate', false);

      const second = await omcCheck(dir);
      expect(second.exitCode).toBe(0);
      expect(runCount()).toBe(2);
      expect(text(second)).not.toMatch(/^  tests\s+reused\s/m);

      // The run that changed nothing is remembered.
      const third = await omcCheck(dir);
      expect(third.exitCode).toBe(0);
      expect(runCount()).toBe(2);
      expect(text(third)).toMatch(/^  tests\s+reused\s/m);
    },
    MANY_RUNS_MS,
  );

  it(
    'a command past the time limit gives unknown, exit 1, and its child is gone',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      const pidFile = join(sandbox, 'slow.pid');
      mark('slow');

      const run = await omcCheck(dir, ['--timeout', '10']);

      expect(run.exitCode).toBe(1);
      expect(text(run)).toContain('timed out after 10 s: the result is unknown');
      expect(text(run)).toContain('omc check: unknown.');
      const pid = readPid(pidFile);
      if (pid === null) throw new Error('the slow command did not start within the time limit');
      await waitFor(() => !isRunning(pid), 'the grandchild of the timed out command to stop');
    },
    MANY_RUNS_MS,
  );

  it.skipIf(process.platform === 'win32')(
    'SIGINT stops the command and its child, and exits 130',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
      const pidFile = join(sandbox, 'slow.pid');
      mark('slow');

      const child = startCheckProcess(dir);
      const done = finished(child);
      await waitFor(() => readPid(pidFile) !== null, 'the slow command to start');
      child.kill('SIGINT');
      const result = await done;

      expect(result.code).toBe(130);
      expect(result.out).toContain('omc check: stopped by SIGINT.');
      const pid = readPid(pidFile);
      if (pid === null) throw new Error('the slow command did not start');
      await waitFor(() => !isRunning(pid), 'the grandchild of the stopped command to stop');
    },
    MANY_RUNS_MS,
  );

  it(
    'a README-only change on a feature branch is not covered and runs nothing',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'README.md', '# changed\n');

      const run = await omcCheck(dir);

      expect(run.exitCode).toBe(0);
      expect(text(run)).toContain('Nothing was checked: only documents changed (README.md). Use --full to run every check.');
      expect(text(run)).not.toMatch(/passed/);
      expect(runCount()).toBe(0);
    },
    MANY_RUNS_MS,
  );

  it(
    'the same README change on main, without origin, runs the full commands',
    async () => {
      const dir = makeRepo();
      writeRepoFile(dir, 'README.md', '# changed\n');

      const run = await omcCheck(dir);

      expect(run.exitCode).toBe(0);
      expect(text(run)).toMatch(/^  tests\s+passed\s+[\d.]+ s\s+npm run test$/m);
      expect(runCount()).toBe(1);
    },
    MANY_RUNS_MS,
  );

  it(
    'a code file that no command checks gives unknown, exit 1 and its name',
    async () => {
      const dir = makeRepo(null);
      writeRepoFile(dir, 'src/b.ts', 'export const b = 1;\n');

      const run = await omcCheck(dir);

      expect(run.exitCode).toBe(1);
      expect(text(run)).toContain('No lint, type or test command was found.');
      expect(text(run)).toContain('Not checked: src/b.ts');
      expect(text(run)).toContain('omc check: unknown.');
    },
    MANY_RUNS_MS,
  );

  it(
    'a note of the plan is printed as a note line and in the JSON result',
    async () => {
      const dir = makeRepo();
      onFeature(dir);
      writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');

      const plain = await omcCheck(dir);
      expect(plain.exitCode).toBe(0);
      expect(text(plain)).toMatch(/^  note: No lint command covers: src\/a\.ts$/m);

      const json = await omcCheck(dir, ['--json']);
      expect(json.exitCode).toBe(0);
      expect(json.json?.notes).toContain('No lint command covers: src/a.ts');
      expect(json.json?.status).toBe('passed');
    },
    MANY_RUNS_MS,
  );

  it(
    'a branch without a change to the base has nothing to check',
    async () => {
      const dir = makeRepo();
      onFeature(dir);

      const run = await omcCheck(dir);

      expect(run.exitCode).toBe(0);
      expect(text(run)).toContain('No changes since main: nothing was checked.');
      expect(runCount()).toBe(0);
    },
    MANY_RUNS_MS,
  );

  it(
    'a --timeout above 2147483 seconds is a usage error with exit 2, and 2147483 is accepted',
    async () => {
      const dir = makeRepo();
      onFeature(dir);

      // The branch has no change, so the accepted limit runs nothing.
      const accepted = await omcCheck(dir, ['--timeout', '2147483']);
      expect(accepted.exitCode).toBe(0);

      const refused = await omcCheck(dir, ['--timeout', '2147484']);
      expect(refused.exitCode).toBe(2);
      expect(text(refused)).toContain('omc check: --timeout must be at most 2147483 seconds.');
      expect(runCount()).toBe(0);
    },
    MANY_RUNS_MS,
  );

  it('a non-positive --timeout is a usage error with exit 2', async () => {
    const dir = makeRepo();
    onFeature(dir);

    const run = await omcCheck(dir, ['--timeout', '0']);

    expect(run.exitCode).toBe(2);
    expect(runCount()).toBe(0);
  });
});
