import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listTempTracked, sweepTempCleanup, trackTempFile } from '../../../scripts/lib/temp-tracker.mjs';
import { runTmpCommand } from '../commands/tmp.js';

const DAY_MS = 24 * 60 * 60 * 1000;

let root: string;
let project: string;
let stateDir: string;

function makeFile(name: string): string {
  const path = join(root, 'tmp-work', name);
  mkdirSync(join(root, 'tmp-work'), { recursive: true });
  writeFileSync(path, 'x');
  return path;
}

beforeEach(() => {
  // The state root is <project>/.omc only without a global state dir: a shell that sets one must not move the state.
  vi.stubEnv('OMC_STATE_DIR', '');
  vi.stubEnv('OMC_DISABLE_MULTIREPO', '');
  root = mkdtempSync(join(tmpdir(), 'omc-tmp-command-'));
  project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  // A git project: the state root is <project>/.omc, the same as the command resolves.
  execFileSync('git', ['init', '-q'], { cwd: project });
  stateDir = join(project, '.omc', 'state');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('omc tmp', () => {
  it('status lists the tracked files with their category', () => {
    const testFile = makeFile('test_a.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: testFile });

    const out = runTmpCommand('status', { cwd: project }).output;

    expect(out).toContain(`[test] ${realpathSync(testFile)}`);
  });

  it('dry-run lists the temp files a clean would delete and deletes nothing', () => {
    const old = makeFile('tmp_old.txt');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: old, now: new Date(Date.now() - 8 * DAY_MS) });

    const out = runTmpCommand('dry-run', { cwd: project }).output;

    expect(out).toContain('tmp_old.txt');
    expect(existsSync(old)).toBe(true);
  });

  it('clean deletes temp files older than seven days and keeps the younger ones', () => {
    const old = makeFile('tmp_old.txt');
    const fresh = makeFile('tmp_new.txt');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: old, now: new Date(Date.now() - 8 * DAY_MS) });
    trackTempFile({ stateDir, sessionId: 'sA', filePath: fresh, now: new Date(Date.now() - DAY_MS) });

    runTmpCommand('clean', { cwd: project });

    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('track refuses a file inside the project directory with the project-dir rule', () => {
    // A plain directory under the temp root, not a git project: only the project-dir rule can refuse it.
    const app = join(root, 'app');
    mkdirSync(app, { recursive: true });
    const file = join(app, 'test_main.py');
    writeFileSync(file, 'x');

    const result = runTmpCommand('track', { cwd: app, filePath: file, category: 'test' });

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('project-dir');
    // A directory that is not a git project shares one state root, so the check is for this file only.
    expect(runTmpCommand('status', { cwd: app }).output).not.toContain('test_main.py');
  });

  it('track refuses a file inside a git tree with the git-tree rule', () => {
    const repo = join(root, 'other-repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const file = join(repo, 'src', 'notes.md');
    writeFileSync(file, 'x');

    const result = runTmpCommand('track', { cwd: project, filePath: file, category: 'temp' });

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('git-tree');
  });

  it('clean never collects a file tracked by hand as test, because no session ends under the manual id', () => {
    const file = makeFile('test_manual.py');
    expect(runTmpCommand('track', { cwd: project, filePath: file, category: 'test' }).exitCode).toBe(0);

    expect(runTmpCommand('clean', { cwd: project }).output).toBe('Nothing to delete.');
    expect(existsSync(file)).toBe(true);
  });

  it('forget removes the row and keeps the file', () => {
    const file = makeFile('test_f.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });

    const out = runTmpCommand('forget', { cwd: project, filePath: file }).output;

    expect(out).toContain('Forgot 1');
    expect(existsSync(file)).toBe(true);
    expect(runTmpCommand('status', { cwd: project }).output).not.toContain('test_f.py');
  });
});

describe('omc tmp track under a temp root of its own', () => {
  let savedTmpdir: string | undefined;
  let tmp: string;

  const savedTempVars: Record<string, string | undefined> = {};

  beforeEach(() => {
    // os.tmpdir() reads TMPDIR on each call, so this makes the temp root a directory of the test.
    tmp = join(root, 'tmproot');
    mkdirSync(tmp);
    savedTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    // os.tmpdir() reads TEMP and TMP on Windows.
    for (const name of ['TEMP', 'TMP']) {
      savedTempVars[name] = process.env[name];
      process.env[name] = tmp;
    }
  });

  afterEach(() => {
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
    for (const name of ['TEMP', 'TMP']) {
      if (savedTempVars[name] === undefined) delete process.env[name];
      else process.env[name] = savedTempVars[name];
    }
  });

  it('clean collects a manually tracked temp file whose name is not a temp name', () => {
    const file = join(tmp, 'build.log');
    writeFileSync(file, 'x');
    expect(runTmpCommand('track', { cwd: project, filePath: file, category: 'temp' }).exitCode).toBe(0);
    const tracked = listTempTracked(stateDir).map((entry) => entry.path);

    const swept = sweepTempCleanup({ stateDir, now: new Date(Date.now() + 8 * DAY_MS) });

    expect(swept.deleted).toEqual(tracked);
    expect(existsSync(file)).toBe(false);
  });

  it('refuses a file in a claude-* directory under the temp root with the claude-dir rule', () => {
    const dir = join(tmp, 'claude-run');
    mkdirSync(dir);
    const file = join(dir, 'test_run.py');
    writeFileSync(file, 'x');

    const result = runTmpCommand('track', { cwd: project, filePath: file, category: 'test' });

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('claude-dir');
  });

  it('tracks a file in the temp root when the cwd is the temp root, which is not a project under it', () => {
    const file = join(tmp, 'test_at_root.py');
    writeFileSync(file, 'x');

    const result = runTmpCommand('track', { cwd: tmp, filePath: file, category: 'test' });

    expect(result.output).not.toContain('project-dir');
    expect(result.exitCode).toBe(0);
  });

  it('tracks a file in the temp root when the cwd is an ancestor of the temp root', () => {
    const file = join(tmp, 'test_from_ancestor.py');
    writeFileSync(file, 'x');

    const result = runTmpCommand('track', { cwd: root, filePath: file, category: 'test' });

    expect(result.output).not.toContain('project-dir');
    expect(result.exitCode).toBe(0);
  });
});
