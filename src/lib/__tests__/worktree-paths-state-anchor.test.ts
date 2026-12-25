/**
 * resolveSessionStateAnchor: a git subdirectory anchors project state at its worktree root (or at the literal git
 * toplevel under OMC_STATE_DIR), while a directory outside git keeps its own path. The session state helpers
 * anchor their directory argument the same way.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskListEnv } from '../task-list-read.js';
import {
  clearWorktreeCache,
  getOmcRoot,
  getSessionStateDir,
  listSessionIds,
  resolveSessionStatePaths,
  resolveSessionStateAnchor,
} from '../worktree-paths.js';

describe('resolveSessionStateAnchor', () => {
  let tmp: string;
  let repo: string;
  let subdir: string;
  let plain: string;
  const centralized = () => ({ OMC_STATE_DIR: join(tmp, 'centralized') });

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'omc-state-anchor-')));
    repo = join(tmp, 'repo');
    subdir = join(repo, 'docs', 'nested');
    plain = join(tmp, 'plain');
    mkdirSync(subdir, { recursive: true });
    mkdirSync(plain);
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' });
    clearWorktreeCache();
  });

  afterEach(() => {
    clearWorktreeCache();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('anchors a git subdirectory at its worktree root, while getOmcRoot keeps the subdirectory literal', () => {
    expect(resolveSessionStateAnchor(subdir, {})).toBe(repo);
    expect(getOmcRoot(subdir, {})).toBe(join(subdir, '.omc'));
    expect(getOmcRoot(resolveSessionStateAnchor(subdir, {}), {})).toBe(join(repo, '.omc'));
  });

  it('keeps a directory outside git on its own path', () => {
    expect(resolveSessionStateAnchor(plain, {})).toBe(plain);
  });

  it('anchors a git subdirectory at the git toplevel under OMC_STATE_DIR', () => {
    expect(resolveSessionStateAnchor(subdir, centralized())).toBe(repo);
  });

  it('keeps a directory outside git on its own path under OMC_STATE_DIR', () => {
    expect(resolveSessionStateAnchor(plain, centralized())).toBe(plain);
  });

  it('gives a git subdirectory and its git root the same centralized state directory', () => {
    const env = centralized();
    expect(getOmcRoot(resolveSessionStateAnchor(subdir, env), env)).toBe(getOmcRoot(repo, env));
  });

  it('resolves the task list log directory of a git subdirectory to the git root', () => {
    expect(taskListEnv(subdir, {}, {}).OMC_TASK_LIST_LOG_DIR).toBe(join(repo, '.omc', 'state', 'task-list'));
  });

  it('resolves session state paths of a git subdirectory under the git root', () => {
    const expected = join(repo, '.omc', 'state', 'sessions', 'sess-1', 'mission-state.json');
    const fromSubdir = resolveSessionStatePaths('mission', 'sess-1', subdir);
    expect(fromSubdir.sessionScoped).toBe(expected);
    expect(fromSubdir.effectiveWrite).toBe(expected);
    expect(resolveSessionStatePaths('mission', 'sess-1', repo).sessionScoped).toBe(expected);
  });

  it('finds the session state directory and the session ids of a git subdirectory under the git root', () => {
    const sessionDir = join(repo, '.omc', 'state', 'sessions', 'sess-1');
    mkdirSync(sessionDir, { recursive: true });
    expect(getSessionStateDir('sess-1', subdir)).toBe(sessionDir);
    expect(listSessionIds(subdir)).toEqual(['sess-1']);
  });
});
