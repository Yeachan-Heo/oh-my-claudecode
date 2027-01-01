import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { runChecks } from '../../features/change-check/run.js';
import { FEEDBACK_BASELINE_FILENAME } from '../../hooks/ralph/feedback-baseline.js';
import { getStoryGoverningCriteriaRevision } from '../../hooks/ralph/prd.js';
import { VERIFY_CACHE_FILENAME } from '../../hooks/ralph/verify-cache.js';
import { approvedRalphVerify as ralphVerify } from '../../__tests__/helpers/ralph-approval.js';
import { ralphCloseout } from '../commands/ralph.js';

const SESSION = 'session-verify-related';
const NOW = new Date('2026-12-31T12:00:00Z');
/** npm starts a process per run and the default test timeout is shorter than a few of them. */
const PACKAGE_TEST_TIMEOUT_MS = 120_000;
/** Git variables that point at another repository; a test repository must not see them. */
const SCRUBBED = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];
const IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
const tempRoots: string[] = [];
/** Writes the marker that makes the fake Vitest fail. It sits under `.omc/`, which git ignores and a pass key does not name. */
const FAIL_MARKER_COMMAND = `node -e "require('fs').writeFileSync('.omc/fail-marker', '')"`;

beforeAll(() => {
  for (const key of SCRUBBED) delete process.env[key];
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim();
}

/** Stages every change, commits it, and returns the new HEAD. */
function commitAll(directory: string, message: string): string {
  git(directory, ['add', '-A']);
  git(directory, ['commit', '--quiet', '-m', message]);
  return git(directory, ['rev-parse', 'HEAD']);
}

/**
 * The Vitest that the test scripts run. It appends its arguments to `log`. A `--changed` run finds no test when FAKE_VITEST_NO_RELATED=1,
 * as Vitest does for a change that no test imports. A `--changed` run with FAKE_VITEST_COVERAGE_FAIL=1 passes its tests and still exits 1 on
 * the coverage threshold. Otherwise it fails while index.js says BROKEN or `.omc/fail-marker` exists, and passes.
 */
function fakeVitestSource(log: string): string {
  return [
    "import { appendFileSync, existsSync, readFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    `appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');`,
    "if (args.includes('--changed') && process.env.FAKE_VITEST_NO_RELATED === '1') {",
    "  console.log('No test files found, exiting with code 1');",
    '  process.exitCode = 1;',
    "} else if (args.includes('--changed') && process.env.FAKE_VITEST_COVERAGE_FAIL === '1') {",
    "  console.log('Tests  1 passed (1)');",
    "  console.log('ERROR: Coverage for lines (90%) does not meet global threshold (95%)');",
    '  process.exitCode = 1;',
    "} else if (readFileSync('index.js', 'utf8').includes('BROKEN') || existsSync('.omc/fail-marker')) {",
    "  console.log('FAIL index.js');",
    '  process.exitCode = 1;',
    '} else {',
    "  console.log('Tests  1 passed (1)');",
    '}',
    '',
  ].join('\n');
}

/** Installs the fake Vitest as the package's `vitest` binary: a shell script for POSIX and a command shim for Windows. */
function installFakeVitest(directory: string, log: string): void {
  mkdirSync(join(directory, 'node_modules', 'vitest'), { recursive: true });
  mkdirSync(join(directory, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(directory, 'node_modules', 'vitest', 'cli.mjs'), fakeVitestSource(log));
  writeFileSync(join(directory, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\nexec node "$(dirname "$0")/../vitest/cli.mjs" "$@"\n', { mode: 0o755 });
  writeFileSync(join(directory, 'node_modules', '.bin', 'vitest.cmd'), '@node "%~dp0\\..\\vitest\\cli.mjs" %*\r\n');
}

interface Workspace {
  directory: string;
  /** Outside the repository, so the log does not change the tree. */
  log: string;
}

/**
 * A repository with one commit: a package.json whose `test` and `test:run` scripts run the fake Vitest, `index.js` as the code under
 * test, and `files` as further committed files. `node_modules/`, `dist/` and `.omc/` are ignored.
 */
function workspace(files: Record<string, string> = {}): Workspace {
  const directory = tempDir('omc-ralph-verify-related-');
  const log = join(tempDir('omc-ralph-verify-related-log-'), 'runs.txt');
  git(directory, ['init', '--quiet']);
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'verify-related', version: '1.0.0', scripts: { test: 'vitest run', 'test:run': 'vitest run' } }, null, 2));
  writeFileSync(join(directory, '.gitignore'), 'node_modules/\ndist/\n.omc/\n');
  writeFileSync(join(directory, 'index.js'), 'const value = 1;\n');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(directory, dirname(name)), { recursive: true });
    writeFileSync(join(directory, name), text);
  }
  installFakeVitest(directory, log);
  commitAll(directory, 'init');
  return { directory, log };
}

/** The command lines the fake Vitest has run, in order. */
function runs(log: string): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
}

const relatedRuns = (log: string): string[] => runs(log).filter((line) => line.includes('--changed'));
const fullRuns = (log: string): string[] => runs(log).filter((line) => !line.includes('--changed'));

/** A PRD of the session with one story, complete or not, and the feedback commands it declares when given. */
function writePrd(directory: string, complete: boolean, feedbackCommands?: string[]): void {
  const acceptanceCriteria = ['the change is verified'];
  const revision = getStoryGoverningCriteriaRevision({ acceptanceCriteria, criterionAmendments: undefined });
  const prdDir = join(directory, '.omc', 'state', 'sessions', SESSION);
  mkdirSync(prdDir, { recursive: true });
  writeFileSync(join(prdDir, 'prd.json'), JSON.stringify({
    project: 'verify-related',
    branchName: 'main',
    description: 'verify related fixture',
    ...(feedbackCommands ? { feedbackCommands } : {}),
    userStories: [{
      id: 'US-1',
      title: 'Story 1',
      description: 'test story',
      acceptanceCriteria,
      priority: 1,
      passes: complete,
      ...(complete ? { completionCriteriaRevision: revision, architectVerified: true, architectVerificationCriteriaRevision: revision } : {}),
    }],
  }, null, 2));
}

/** A PRD of the session that has no story. */
function writeEmptyPrd(directory: string): void {
  const prdDir = join(directory, '.omc', 'state', 'sessions', SESSION);
  mkdirSync(prdDir, { recursive: true });
  writeFileSync(join(prdDir, 'prd.json'), JSON.stringify({
    project: 'verify-related',
    branchName: 'main',
    description: 'verify related fixture',
    userStories: [],
  }, null, 2));
}

function capture<T>(fn: () => T): { code: T; output: string } {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const code = fn();
    return { code, output: [...log.mock.calls, ...error.mock.calls].map((args) => args.join(' ')).join('\n') };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

/** Records the baseline of the current tree, with the session's PRD still open. */
function recordBaseline(directory: string): void {
  expect(capture(() => ralphVerify({ session: SESSION, writeBaseline: true }, directory, NOW)).code).toBe(0);
}

/** Changes `index.js` to `text` and commits it. */
function changeIndex(directory: string, text: string): void {
  writeFileSync(join(directory, 'index.js'), text);
  commitAll(directory, 'change the code');
}

const PREPARATIONS: Array<[string, (directory: string) => void]> = [
  ['there is no PRD', () => undefined],
  ['the PRD has no story', (directory) => writeEmptyPrd(directory)],
  ['every story is complete', (directory) => {
    writePrd(directory, true);
    capture(() => ralphCloseout({ session: SESSION, deslop: 'completed' }, directory, NOW));
  }],
];

describe('omc ralph verify runs only the related tests of a shared package check', () => {
  beforeEach(() => {
    vi.stubEnv('OMC_HOME', tempDir('omc-ralph-verify-related-home-'));
    vi.stubEnv('OMC_RALPH_VERIFY_REUSE', '1');
    vi.stubEnv('OMC_CHECK_REUSE', '1');
    vi.stubEnv('OMC_RALPH_VERIFY_RELATED', '1');
  });

  it('runs each test script with --changed since the baseline, and reuses that pass', () => {
    const { directory, log } = workspace();
    writePrd(directory, false);
    recordBaseline(directory);
    changeIndex(directory, 'const value = 2;\n');

    const first = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(first.code).toBe(0);
    expect(relatedRuns(log)).toHaveLength(2);
    expect(first.output).toContain('ran only the tests related to the change for "npm run test"');
    expect(first.output).toContain('ran only the tests related to the change for "npm run test:run"');

    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(second.code).toBe(0);
    expect(second.output).toContain('reused a pass of "npm run test" (same files)');
    expect(relatedRuns(log)).toHaveLength(2);
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('fails the gate when a related test fails', () => {
    const { directory, log } = workspace();
    writePrd(directory, false);
    recordBaseline(directory);
    changeIndex(directory, 'BROKEN\n');

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(1);
    expect(run.output).toContain('NEW failure');
    expect(relatedRuns(log)).toHaveLength(2);
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the full command when a related run fails only on the coverage threshold', () => {
    vi.stubEnv('FAKE_VITEST_COVERAGE_FAIL', '1');
    const { directory, log } = workspace();
    writePrd(directory, false);
    recordBaseline(directory);
    changeIndex(directory, 'const value = 2;\n');

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(0);
    expect(run.output).not.toContain('NEW failure');
    expect(relatedRuns(log)).toHaveLength(2);
    // Two full runs for the baseline, then two full runs after the related runs failed.
    expect(fullRuns(log)).toHaveLength(4);
    expect(run.output).not.toContain('ran only the tests related to the change');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the full command when the related run finds no test', () => {
    vi.stubEnv('FAKE_VITEST_NO_RELATED', '1');
    const { directory, log } = workspace();
    writePrd(directory, false);
    recordBaseline(directory);
    changeIndex(directory, 'const value = 2;\n');

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(0);
    expect(relatedRuns(log)).toHaveLength(2);
    // Two runs for the baseline and two full runs after the related runs found no test.
    expect(fullRuns(log)).toHaveLength(4);
    expect(run.output).not.toContain('ran only the tests related to the change');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it.each(PREPARATIONS)('runs the full command when %s', (_label, prepare) => {
    const { directory, log } = workspace();
    prepare(directory);
    recordBaseline(directory);
    changeIndex(directory, 'const value = 2;\n');

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(0);
    expect(relatedRuns(log)).toEqual([]);
    expect(run.output).not.toContain('ran only the tests related to the change');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the full command for a command that the baseline failed', () => {
    const { directory, log } = workspace();
    writePrd(directory, false);
    changeIndex(directory, 'BROKEN\n');
    recordBaseline(directory);
    changeIndex(directory, 'const value = 2;\n');

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(0);
    expect(relatedRuns(log)).toEqual([]);
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the full command when the baseline has no head', () => {
    const { directory, log } = workspace();
    writePrd(directory, false);
    recordBaseline(directory);
    const baselineFile = join(directory, '.omc', 'state', 'sessions', SESSION, FEEDBACK_BASELINE_FILENAME);
    const document = JSON.parse(readFileSync(baselineFile, 'utf8')) as Record<string, unknown>;
    expect(document.head).toMatch(/^[0-9a-f]{40,64}$/);
    delete document.head;
    writeFileSync(baselineFile, JSON.stringify(document, null, 2));
    changeIndex(directory, 'const value = 2;\n');

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(0);
    expect(relatedRuns(log)).toEqual([]);
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the full command when the baseline head is not an ancestor of HEAD', () => {
    const { directory, log } = workspace();
    const initial = git(directory, ['rev-parse', 'HEAD']);
    writePrd(directory, false);
    changeIndex(directory, 'const value = 2;\n');
    recordBaseline(directory);
    git(directory, ['reset', '--quiet', '--hard', initial]);

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(0);
    expect(relatedRuns(log)).toEqual([]);
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the full command when a test names a changed file', () => {
    const { directory, log } = workspace({
      'scripts/x.mjs': 'export const x = 1;\n',
      'check.test.mjs': "const script = new URL('./scripts/x.mjs', import.meta.url);\n",
    });
    writePrd(directory, false);
    recordBaseline(directory);
    writeFileSync(join(directory, 'scripts', 'x.mjs'), 'export const x = 2;\n');
    commitAll(directory, 'change the script');

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(0);
    expect(relatedRuns(log)).toEqual([]);
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('keeps the related run out of the verify cache', () => {
    const { directory, log } = workspace();
    writePrd(directory, false);
    recordBaseline(directory);
    changeIndex(directory, 'const value = 2;\n');

    expect(capture(() => ralphVerify({ session: SESSION }, directory, NOW)).code).toBe(0);
    expect(relatedRuns(log)).toHaveLength(2);
    const cachePath = join(directory, '.omc', 'state', 'sessions', SESSION, VERIFY_CACHE_FILENAME);
    const cache = existsSync(cachePath) ? (JSON.parse(readFileSync(cachePath, 'utf8')) as Record<string, unknown>) : {};
    // The cache names each entry by its directory and command, so the entries of this directory are what to look at.
    expect(Object.keys(cache).filter((key) => key.startsWith(`${directory}\n`))).toEqual([]);
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('does not let a related pass stand in for omc check --full', async () => {
    const { directory, log } = workspace();
    writePrd(directory, false);
    recordBaseline(directory);
    changeIndex(directory, 'const value = 2;\n');
    expect(capture(() => ralphVerify({ session: SESSION }, directory, NOW)).code).toBe(0);
    expect(relatedRuns(log)).toHaveLength(2);

    const fullBefore = fullRuns(log).length;
    await runChecks({ cwd: directory, full: true, fresh: false, timeoutMs: 600_000 }, () => {});
    expect(fullRuns(log).length).toBeGreaterThan(fullBefore);
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the full command when OMC_RALPH_VERIFY_RELATED is not 1', () => {
    delete process.env.OMC_RALPH_VERIFY_RELATED;
    const { directory, log } = workspace();
    writePrd(directory, false);
    recordBaseline(directory);
    changeIndex(directory, 'const value = 2;\n');

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(0);
    expect(relatedRuns(log)).toEqual([]);
    expect(run.output).not.toContain('ran only the tests related to the change');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('lists a reused related pass in relatedCommands of the JSON report', () => {
    const { directory, log } = workspace();
    writePrd(directory, false);
    recordBaseline(directory);
    changeIndex(directory, 'const value = 2;\n');
    expect(capture(() => ralphVerify({ session: SESSION }, directory, NOW)).code).toBe(0);
    expect(relatedRuns(log)).toHaveLength(2);

    const second = capture(() => ralphVerify({ session: SESSION, json: true }, directory, NOW));
    expect(second.code).toBe(0);
    expect(relatedRuns(log)).toHaveLength(2);
    const report = JSON.parse(second.output.split('\n').find((line) => line.startsWith('{')) ?? 'null') as { relatedCommands: string[] } | null;
    expect(report?.relatedCommands).toEqual(['npm run test', 'npm run test:run']);
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('forgets the pass without earlier commands when a run fails, so omc check does not reuse it', async () => {
    delete process.env.OMC_RALPH_VERIFY_RELATED;
    const { directory, log } = workspace();
    writePrd(directory, false);
    recordBaseline(directory);
    writePrd(directory, false, [FAIL_MARKER_COMMAND, 'npm run test', 'npm run test:run']);

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(1);
    expect(run.output).toContain('NEW failure');
    const before = fullRuns(log).length;

    await runChecks({ cwd: directory, full: true, fresh: false, timeoutMs: 600_000 }, () => {});
    expect(fullRuns(log).length).toBeGreaterThan(before);
  }, PACKAGE_TEST_TIMEOUT_MS);
});
