/**
 * guards.factcheck.strict_project_patterns: the mode a run takes when the caller names none.
 * Tested through runFactcheck (what the command calls) and through factcheckClaimsCommand itself.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runFactcheck } from '../index.js';
import { factcheckClaimsCommand } from '../../../cli/commands/factcheck.js';
import { getWorktreeRoot } from '../../../lib/worktree-paths.js';

// Wraps the real getWorktreeRoot so a test can assert whether a run probes git at all.
vi.mock('../../../lib/worktree-paths.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/worktree-paths.js')>();
  return { ...actual, getWorktreeRoot: vi.fn(actual.getWorktreeRoot) };
});

let root: string;
let projectDir: string;

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function writeUserGuards(factcheck: unknown): void {
  const dir = join(root, 'config', 'claude-omc');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.jsonc'), JSON.stringify({ guards: { factcheck } }));
}

function claimsFor(cwd: string): Record<string, unknown> {
  return {
    schema_version: '1.0',
    run_id: 'run-1',
    ts: '2026-12-27T10:00:00+01:00',
    cwd,
    mode: 'ralph',
    files_modified: [],
    files_created: [],
    artifacts_expected: [],
    gates: {
      selftest_ran: true,
      goldens_ran: true,
      sentinel_stop_smoke_ran: true,
      shadow_leak_check_ran: true,
    },
    commands_executed: [],
  };
}

function modeOf(factcheck: unknown, options: { mode?: 'strict' | 'quick' | 'manual' } = {}): string {
  writeUserGuards(factcheck);
  return runFactcheck(claimsFor(projectDir), { workspace: projectDir, ...options }).mode;
}

beforeEach(() => {
  vi.mocked(getWorktreeRoot).mockClear();
  root = mkdtempSync(join(tmpdir(), 'factcheck-strict-'));
  projectDir = join(root, 'my-app');
  mkdirSync(projectDir);
  // The user config lives under XDG_CONFIG_HOME on POSIX and under APPDATA on Windows.
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'config'));
  vi.stubEnv('APPDATA', join(root, 'config'));
  // loadConfig reads the project file from process.cwd(); keep it on the temp project.
  vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('guards.factcheck.strict_project_patterns', () => {
  it('a matching project directory name runs in strict mode when no mode is named', () => {
    expect(modeOf({ mode: 'quick', strict_project_patterns: ['my-*'] })).toBe('strict');
  });

  it('strict mode applies: a false gate fails the check', () => {
    writeUserGuards({ mode: 'quick', strict_project_patterns: ['my-?pp'] });
    const claims = claimsFor(projectDir);
    (claims.gates as Record<string, boolean>).goldens_ran = false;
    expect(runFactcheck(claims, { workspace: projectDir }).verdict).toBe('FAIL');
  });

  it('a mode passed by the caller wins over a matching pattern', () => {
    expect(modeOf({ mode: 'quick', strict_project_patterns: ['my-*'] }, { mode: 'quick' })).toBe('quick');
  });

  it('no matching pattern uses guards.factcheck.mode', () => {
    expect(modeOf({ mode: 'manual', strict_project_patterns: ['other-*'] })).toBe('manual');
  });

  it('an empty list uses guards.factcheck.mode', () => {
    expect(modeOf({ mode: 'manual', strict_project_patterns: [] })).toBe('manual');
  });

  it('a non-list value is ignored and does not throw', () => {
    // As a string, the pattern would be walked character by character, and its '*' would match anything.
    expect(modeOf({ mode: 'manual', strict_project_patterns: 'my-*' })).toBe('manual');
  });

  it('non-string entries are skipped while string entries still match', () => {
    expect(modeOf({ mode: 'manual', strict_project_patterns: [42, null, 'my-*'] })).toBe('strict');
    expect(modeOf({ mode: 'manual', strict_project_patterns: [42, null] })).toBe('manual');
  });

  it('an empty list does not probe git for the project root', () => {
    expect(modeOf({ mode: 'manual', strict_project_patterns: [] })).toBe('manual');
    expect(getWorktreeRoot).not.toHaveBeenCalled();
  });

  it('a workspace inside a git repository is judged by the repository root name', () => {
    git(projectDir, ['init', '-q']);
    const workspace = join(projectDir, 'sub');
    mkdirSync(workspace);
    writeUserGuards({ mode: 'manual', strict_project_patterns: ['my-*'] });

    expect(runFactcheck(claimsFor(workspace), { workspace }).mode).toBe('strict');
  });

  it('a workspace outside git is judged by its own directory name', () => {
    const workspace = join(projectDir, 'sub');
    mkdirSync(workspace);
    writeUserGuards({ mode: 'manual', strict_project_patterns: ['my-*'] });

    expect(runFactcheck(claimsFor(workspace), { workspace }).mode).toBe('manual');
  });

  it('a git worktree is judged by its own root name, not the name of the main repository', () => {
    git(projectDir, ['init', '-q']);
    git(projectDir, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const worktree = join(root, 'my-wt');
    git(projectDir, ['worktree', 'add', '-q', '--detach', worktree]);
    writeUserGuards({ mode: 'manual', strict_project_patterns: ['my-wt'] });

    expect(runFactcheck(claimsFor(worktree), { workspace: worktree }).mode).toBe('strict');
    expect(runFactcheck(claimsFor(projectDir), { workspace: projectDir }).mode).toBe('manual');
  });

  it('omc factcheck --claims runs the same mode selection', () => {
    writeUserGuards({ mode: 'quick', strict_project_patterns: ['my-*'] });
    const claimsPath = join(root, 'claims.json');
    writeFileSync(claimsPath, JSON.stringify(claimsFor(projectDir)));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(factcheckClaimsCommand(claimsPath)).toBe(0);
    expect(log).toHaveBeenCalledWith('PASS (mode strict)');
  });
});
