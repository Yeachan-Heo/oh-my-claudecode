import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { trackTempFile } from '../../../scripts/lib/temp-tracker.mjs';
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
  root = mkdtempSync(join(tmpdir(), 'omc-tmp-command-'));
  project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  // A git project: the state root is <project>/.omc, the same as the command resolves.
  execFileSync('git', ['init', '-q'], { cwd: project });
  stateDir = join(project, '.omc', 'state');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('omc tmp', () => {
  it('status lists the tracked files with their category', () => {
    const testFile = makeFile('test_a.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: testFile });

    const out = runTmpCommand('status', { cwd: project });

    expect(out).toContain(`[test] ${realpathSync(testFile)}`);
  });

  it('dry-run lists the temp files a clean would delete and deletes nothing', () => {
    const old = makeFile('tmp_old.txt');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: old, now: new Date(Date.now() - 8 * DAY_MS) });

    const out = runTmpCommand('dry-run', { cwd: project });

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

  it('uses the normalized repository state from a subdirectory', () => {
    const repo = join(root, 'repo-subdir');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const subdir = join(repo, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    const normalizedState = join(repo, '.omc', 'state');
    const file = makeFile('test_subdir.py');
    trackTempFile({ stateDir: normalizedState, sessionId: 'sB', filePath: file });

    expect(runTmpCommand('status', { cwd: subdir })).toContain('test_subdir.py');
    expect(runTmpCommand('forget', { cwd: subdir, filePath: file })).toContain('Forgot 1');
  });

  it('keeps legacy subdirectory records visible across all actions', () => {
    const repo = join(root, 'repo-legacy');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const subdir = join(repo, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    const legacyState = join(subdir, '.omc', 'state');
    const testFile = makeFile('test_legacy_sub.py');
    const oldTemp = makeFile('tmp_legacy_old.txt');
    trackTempFile({ stateDir: legacyState, sessionId: 'sLegacy', filePath: testFile });
    trackTempFile({ stateDir: legacyState, sessionId: 'sLegacy', filePath: oldTemp, now: new Date(Date.now() - 8 * DAY_MS) });

    expect(runTmpCommand('status', { cwd: subdir })).toContain('test_legacy_sub.py');
    expect(runTmpCommand('dry-run', { cwd: subdir })).toContain('tmp_legacy_old.txt');
    expect(existsSync(oldTemp)).toBe(true);

    expect(runTmpCommand('clean', { cwd: subdir })).toContain('tmp_legacy_old.txt');
    expect(existsSync(oldTemp)).toBe(false);

    expect(runTmpCommand('forget', { cwd: subdir, filePath: testFile })).toContain('Forgot 1');
    expect(runTmpCommand('status', { cwd: subdir })).not.toContain('test_legacy_sub.py');
  });

  it('forget removes the row and keeps the file', () => {
    const file = makeFile('test_f.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });

    const out = runTmpCommand('forget', { cwd: project, filePath: file });

    expect(out).toContain('Forgot 1');
    expect(existsSync(file)).toBe(true);
    expect(runTmpCommand('status', { cwd: project })).not.toContain('test_f.py');
  });
});
