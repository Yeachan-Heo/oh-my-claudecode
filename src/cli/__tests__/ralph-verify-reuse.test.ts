import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';

import { runChecks } from '../../features/change-check/run.js';
import { ralphCloseout } from '../commands/ralph.js';
import { approvedRalphVerify as ralphVerify } from '../../__tests__/helpers/ralph-approval.js';
import { getStoryGoverningCriteriaRevision } from '../../hooks/ralph/prd.js';

const tempRoots: string[] = [];
const SESSION = 'session-verify-reuse';
const NOW = new Date('2026-12-16T12:00:00Z');
/** npm starts a process per run and the default test timeout is shorter than a few of them. */
const PACKAGE_TEST_TIMEOUT_MS = 120_000;

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'pipe' });
}

interface Workspace {
  directory: string;
  counter: string;
  cachePath: string;
}

/** A repository with one commit, and a counter file in its own temp directory outside the repository. */
function workspace(): Workspace {
  const directory = mkdtempSync(join(tmpdir(), 'omc-ralph-verify-reuse-'));
  tempRoots.push(directory);
  git(directory, ['init', '--quiet']);
  writeFileSync(join(directory, 'tracked.txt'), 'v1\n');
  git(directory, ['add', 'tracked.txt']);
  git(directory, ['commit', '--quiet', '-m', 'init']);
  const counterDir = mkdtempSync(join(tmpdir(), 'omc-ralph-verify-counter-'));
  tempRoots.push(counterDir);
  return {
    directory,
    counter: join(counterDir, 'runs.txt'),
    cachePath: join(directory, '.omc', 'state', 'sessions', SESSION, 'ralph-verify-cache.json'),
  };
}

/** A feedback command that appends one line to the counter file each time it runs. */
function countingCommand(counter: string): string {
  return `node -e "require('fs').appendFileSync('${counter.split(sep).join('/')}', 'run\\n')"`;
}

function runCount(counter: string): number {
  return existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0;
}

/** A PRD with one story. A null command leaves `feedbackCommands` out, so the commands come from package.json. */
function writePrd(directory: string, command: string | null, complete: boolean): void {
  const acceptanceCriteria = ['the change is verified'];
  const revision = getStoryGoverningCriteriaRevision({ acceptanceCriteria, criterionAmendments: undefined });
  const prdDir = join(directory, '.omc', 'state', 'sessions', SESSION);
  mkdirSync(prdDir, { recursive: true });
  writeFileSync(join(prdDir, 'prd.json'), JSON.stringify({
    project: 'verify-reuse',
    branchName: 'main',
    description: 'verify reuse fixture',
    feedbackCommands: command === null ? undefined : [command],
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

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  delete process.env.OMC_RALPH_VERIFY_REUSE;
  delete process.env.OMC_SESSION_ID;
});

describe('omc ralph verify result reuse', () => {
  it('reuses the remembered result when the HEAD and tree are unchanged', () => {
    process.env.OMC_RALPH_VERIFY_REUSE = '1';
    const { directory, counter, cachePath } = workspace();
    writePrd(directory, countingCommand(counter), false);

    const first = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(runCount(counter)).toBe(1);
    expect(first.output).not.toContain('reused');
    expect(second.output).toContain('reused');
    expect(second.output).toContain(cachePath);
    expect(existsSync(cachePath)).toBe(true);
  });

  it('runs the command again after a tracked file changes', () => {
    process.env.OMC_RALPH_VERIFY_REUSE = '1';
    const { directory, counter } = workspace();
    writePrd(directory, countingCommand(counter), false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(runCount(counter)).toBe(1);

    writeFileSync(join(directory, 'tracked.txt'), 'v2\n');
    const third = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(third.output).not.toContain('reused');
  });

  it('runs the command again after an uncommitted change in a sibling package', () => {
    process.env.OMC_RALPH_VERIFY_REUSE = '1';
    const counter = counterFile();
    const directory = monorepoWorkspace({ alpha: {}, beta: {} });
    writePrd(directory, countingCommand(counter), false);
    const alpha = join(directory, 'packages', 'alpha');
    capture(() => ralphVerify({ session: SESSION }, alpha, NOW));
    capture(() => ralphVerify({ session: SESSION }, alpha, NOW));
    expect(runCount(counter)).toBe(1);

    writeFileSync(join(directory, 'packages', 'beta', 'package.json'), JSON.stringify({ name: 'verify-reuse-beta', version: '1.0.1', scripts: {} }, null, 2));
    const third = capture(() => ralphVerify({ session: SESSION }, alpha, NOW));

    expect(runCount(counter)).toBe(2);
    expect(third.output).not.toContain('reused');
  });

  it('runs the command every time with --fresh', () => {
    process.env.OMC_RALPH_VERIFY_REUSE = '1';
    const { directory, counter } = workspace();
    writePrd(directory, countingCommand(counter), false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    const fresh = capture(() => ralphVerify({ session: SESSION, fresh: true }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(fresh.output).not.toContain('reused');
  });

  it('runs the command every time while the PRD is complete', () => {
    process.env.OMC_RALPH_VERIFY_REUSE = '1';
    const { directory, counter } = workspace();
    writePrd(directory, countingCommand(counter), true);
    capture(() => ralphCloseout({ session: SESSION, deslop: 'completed' }, directory, NOW));

    const first = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused');
  });

  it('runs the command every time when the switch is off', () => {
    const { directory, counter, cachePath } = workspace();
    writePrd(directory, countingCommand(counter), false);

    capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused');
    expect(existsSync(cachePath)).toBe(false);
  });
});

/** A counter file in a temp directory outside any repository. */
function counterFile(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-ralph-verify-count-')));
  tempRoots.push(dir);
  return join(dir, 'runs.txt');
}

/** A package script that appends one line to `counter` each time it runs, then exits with `exitCode`. */
function countingScript(counter: string, exitCode = 0): string {
  return `node -e "require('fs').appendFileSync('${counter.split(sep).join('/')}', 'run\\n');process.exit(${exitCode})"`;
}

/**
 * A repository with one commit whose package.json holds `scripts`. `dist/` is ignored, so build output stays out of the tree.
 * `files` are top-level files of the commit.
 */
function packageWorkspace(scripts: Record<string, string>, files: Record<string, string> = {}): string {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-ralph-verify-pkg-')));
  tempRoots.push(directory);
  git(directory, ['init', '--quiet']);
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'verify-reuse', version: '1.0.0', scripts }, null, 2));
  writeFileSync(join(directory, '.gitignore'), 'dist/\n');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text);
  git(directory, ['add', '-A']);
  git(directory, ['commit', '--quiet', '-m', 'init']);
  return directory;
}

/** A commit that changes no file: HEAD moves while the tree stays the same. */
function commitWithoutChange(directory: string): void {
  git(directory, ['commit', '--allow-empty', '--quiet', '-m', 'no content change']);
}

/**
 * A repository with one commit: `rootScripts` in its root package.json, and a package under packages/ for each entry of `packages`,
 * with its own scripts. `dist/` and `.omc/` are ignored, so build output and session state stay out of the tree.
 */
function monorepoWorkspace(packages: Record<string, Record<string, string>>, rootScripts: Record<string, string> = {}): string {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-ralph-verify-mono-')));
  tempRoots.push(directory);
  git(directory, ['init', '--quiet']);
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'verify-reuse-root', version: '1.0.0', scripts: rootScripts }, null, 2));
  writeFileSync(join(directory, '.gitignore'), 'dist/\n.omc/\n');
  writeFileSync(join(directory, 'tracked.txt'), 'v1\n');
  for (const [name, scripts] of Object.entries(packages)) {
    const packageDir = join(directory, 'packages', name);
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: `verify-reuse-${name}`, version: '1.0.0', scripts }, null, 2));
  }
  git(directory, ['add', '-A']);
  git(directory, ['commit', '--quiet', '-m', 'init']);
  return directory;
}

/** A PRD of the session that has no story. */
function writeEmptyPrd(directory: string): void {
  const prdDir = join(directory, '.omc', 'state', 'sessions', SESSION);
  mkdirSync(prdDir, { recursive: true });
  writeFileSync(join(prdDir, 'prd.json'), JSON.stringify({
    project: 'verify-reuse',
    branchName: 'main',
    description: 'verify reuse fixture',
    userStories: [],
  }, null, 2));
}

describe('omc ralph verify shared check passes', () => {
  beforeEach(() => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-ralph-verify-home-')));
    tempRoots.push(home);
    vi.stubEnv('OMC_HOME', home);
    process.env.OMC_RALPH_VERIFY_REUSE = '1';
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reuses a pass of the test script when a commit changes no content', () => {
    const counter = counterFile();
    const directory = packageWorkspace({ test: countingScript(counter) });
    writePrd(directory, null, false);

    const first = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    commitWithoutChange(directory);
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(runCount(counter)).toBe(1);
    expect(second.output).toContain('reused a pass of "npm run test" (same files)');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the test again after a tracked file changes', () => {
    const counter = counterFile();
    const directory = packageWorkspace({ test: countingScript(counter) }, { 'tracked.txt': 'v1\n' });
    writePrd(directory, null, false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    writeFileSync(join(directory, 'tracked.txt'), 'v2\n');
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the test every time with OMC_CHECK_REUSE=0', () => {
    vi.stubEnv('OMC_CHECK_REUSE', '0');
    const counter = counterFile();
    const directory = packageWorkspace({ test: countingScript(counter) });
    writePrd(directory, null, false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    commitWithoutChange(directory);
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the test every time when OMC_RALPH_VERIFY_REUSE is off', () => {
    delete process.env.OMC_RALPH_VERIFY_REUSE;
    const counter = counterFile();
    const directory = packageWorkspace({ test: countingScript(counter) });
    writePrd(directory, null, false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    commitWithoutChange(directory);
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the test every time while the PRD is complete', () => {
    const counter = counterFile();
    const directory = packageWorkspace({ test: countingScript(counter) });
    writePrd(directory, null, true);
    capture(() => ralphCloseout({ session: SESSION, deslop: 'completed' }, directory, NOW));

    const first = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the test every time when the PRD has no story', () => {
    const counter = counterFile();
    const directory = packageWorkspace({ test: countingScript(counter) });
    writeEmptyPrd(directory);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    commitWithoutChange(directory);
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the test every time when there is no PRD', () => {
    const counter = counterFile();
    const directory = packageWorkspace({ test: countingScript(counter) });
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    commitWithoutChange(directory);
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the build every time and reuses the test pass that followed it', () => {
    const buildCounter = counterFile();
    const testCounter = counterFile();
    const directory = packageWorkspace({ build: countingScript(buildCounter), test: countingScript(testCounter) });
    writePrd(directory, null, false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    commitWithoutChange(directory);
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(second.code).toBe(0);
    expect(runCount(buildCounter)).toBe(2);
    expect(runCount(testCounter)).toBe(1);
    expect(second.output).toContain('reused a pass of "npm run test" (same files)');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the build in a second working copy that has no dist/', () => {
    const buildCounter = counterFile();
    const directory = packageWorkspace({ build: countingScript(buildCounter), test: countingScript(counterFile()) });
    writePrd(directory, null, false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-ralph-verify-copy-')));
    tempRoots.push(parent);
    const copy = join(parent, 'copy');
    git(directory, ['worktree', 'add', '--quiet', '--detach', copy]);
    writePrd(copy, null, false);
    const second = capture(() => ralphVerify({ session: SESSION }, copy, NOW));

    expect(second.code).toBe(0);
    expect(runCount(buildCounter)).toBe(2);
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('does not reuse a failing test', () => {
    const counter = counterFile();
    const directory = packageWorkspace({ test: countingScript(counter, 1) });
    writePrd(directory, null, false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    commitWithoutChange(directory);
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the test again after a failing build, which is never shared', () => {
    const buildCounter = counterFile();
    const testCounter = counterFile();
    const directory = packageWorkspace({ build: countingScript(buildCounter, 1), test: countingScript(testCounter) });
    writePrd(directory, null, false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    commitWithoutChange(directory);
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(buildCounter)).toBe(2);
    expect(runCount(testCounter)).toBe(2);
    expect(second.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('does not reuse a test pass that ran on stale build output', async () => {
    const buildScript = `node -e "require('fs').mkdirSync('dist',{recursive:true});require('fs').copyFileSync('a.js','dist/a.js')"`;
    const testScript = `node -e "if(require('fs').readFileSync('dist/a.js','utf8').includes('BAD')){console.log('Error: dist/a.js contains BAD');process.exit(1)}"`;
    const directory = packageWorkspace({ build: buildScript, test: testScript }, { 'a.js': 'good\n' });
    writePrd(directory, null, false);
    const baseline = capture(() => ralphVerify({ session: SESSION, writeBaseline: true }, directory, NOW));
    expect(baseline.code).toBe(0);

    writeFileSync(join(directory, 'a.js'), 'good\nBAD\n');
    // omc check --full runs the test on the stale dist/ and remembers that pass for the changed tree, without the build.
    const check = await runChecks({ cwd: directory, full: true, fresh: false, timeoutMs: 600_000 }, () => {});
    expect(check.checks.map((outcome) => outcome.status)).toEqual(['passed']);

    // ralph's run rebuilds dist/ with BAD first, so the remembered pass does not apply and the test fails.
    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(1);
    expect(run.output).toContain('NEW failure');
    expect(run.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('reuses a pass that omc check --full recorded for the same files', async () => {
    const counter = counterFile();
    const directory = packageWorkspace({ test: countingScript(counter) }, { 'tracked.txt': 'v1\n' });
    writePrd(directory, null, false);
    writeFileSync(join(directory, 'tracked.txt'), 'v2\n');

    const check = await runChecks({ cwd: directory, full: true, fresh: false, timeoutMs: 600_000 }, () => {});
    expect(check.checks.map((outcome) => outcome.status)).toEqual(['passed']);
    expect(runCount(counter)).toBe(1);

    const run = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(run.code).toBe(0);
    expect(runCount(counter)).toBe(1);
    expect(run.output).toContain('reused a pass of "npm run test" (same files)');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('the loop gate neither reads nor writes a shared pass', () => {
    const counter = counterFile();
    const directory = packageWorkspace({ test: countingScript(counter) });
    writePrd(directory, null, false);
    const gate = { session: SESSION, trustedCommands: ['npm run test'] };

    expect(capture(() => ralphVerify(gate, directory, NOW)).code).toBe(0);
    commitWithoutChange(directory);
    expect(capture(() => ralphVerify(gate, directory, NOW)).code).toBe(0);
    expect(runCount(counter)).toBe(2);

    commitWithoutChange(directory);
    const plain = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(runCount(counter)).toBe(3);
    expect(plain.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('runs the test of a second package whose first package passed with the same command', () => {
    const alphaCounter = counterFile();
    const betaCounter = counterFile();
    const directory = monorepoWorkspace({
      alpha: { test: countingScript(alphaCounter) },
      beta: { test: countingScript(betaCounter) },
    });
    writePrd(directory, null, false);

    const alpha = capture(() => ralphVerify({ session: SESSION }, join(directory, 'packages', 'alpha'), NOW));
    const beta = capture(() => ralphVerify({ session: SESSION }, join(directory, 'packages', 'beta'), NOW));

    expect(alpha.code).toBe(0);
    expect(beta.code).toBe(0);
    expect(runCount(alphaCounter)).toBe(1);
    expect(runCount(betaCounter)).toBe(1);
    expect(beta.output).not.toContain('reused a pass');
  }, PACKAGE_TEST_TIMEOUT_MS);

  it('does not let a pass of a package stand for the test of the repository root in omc check', async () => {
    const rootCounter = counterFile();
    const alphaCounter = counterFile();
    const directory = monorepoWorkspace({ alpha: { test: countingScript(alphaCounter) } }, { test: countingScript(rootCounter) });
    writePrd(directory, null, false);
    writeFileSync(join(directory, 'tracked.txt'), 'v2\n');

    const ralph = capture(() => ralphVerify({ session: SESSION }, join(directory, 'packages', 'alpha'), NOW));
    expect(ralph.code).toBe(0);
    expect(runCount(alphaCounter)).toBe(1);

    const check = await runChecks({ cwd: directory, full: true, fresh: false, timeoutMs: 600_000 }, () => {});
    expect(check.status).toBe('passed');
    expect(runCount(rootCounter)).toBe(1);
  }, PACKAGE_TEST_TIMEOUT_MS);
});

describe('verify skill and verifier text', () => {
  const repoRoot = join(import.meta.dirname, '../../..');

  it('adds a Commit column to the evidence matrix', () => {
    const skill = readFileSync(join(repoRoot, 'skills', 'verify', 'SKILL.md'), 'utf8');
    const header = skill.split('\n').find((line) => line.startsWith('| Scenario |'));
    expect(header).toBeDefined();
    expect(header).toContain('| Commit |');
  });

  it('states the reuse rules in the Rules section', () => {
    const skill = readFileSync(join(repoRoot, 'skills', 'verify', 'SKILL.md'), 'utf8');
    const rules = skill.slice(skill.indexOf('## Rules'), skill.indexOf('## Evidence matrix'));
    expect(rules).toContain('importers');
    expect(rules).toContain('full run');
    expect(rules).toContain('without a commit');
  });

  it('defines fresh evidence by the HEAD and the tree digest', () => {
    const verifier = readFileSync(join(repoRoot, 'agents', 'verifier.md'), 'utf8');
    expect(verifier).toContain('HEAD');
    expect(verifier).toContain('tree digest');
    expect(verifier).toContain('reused');
  });
});
