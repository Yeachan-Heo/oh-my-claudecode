import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { installPostToolUseHook, pauseHookViaSentinel } from '../worker-commit-cadence.js';

// Runs the real auto-commit hook command with sh and git, with no mocks.
// GIT_* variables are dropped so that a git hook runner cannot point these git calls at the outer repo.

const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

function hookCommand(worktreePath: string): string {
  const settings = JSON.parse(
    readFileSync(join(worktreePath, '.claude', 'settings.local.json'), 'utf-8'),
  ) as { hooks: { PostToolUse: Array<{ hooks: Array<{ command: string }> }> } };
  return settings.hooks.PostToolUse[0].hooks[0].command;
}

describe('auto-commit hook run from a subdirectory of the worktree', () => {
  let worktreePath: string;
  let sub: string;

  const trackedFiles = (): string =>
    execFileSync('git', ['-C', worktreePath, 'ls-files'], { encoding: 'utf-8', env: cleanEnv });

  beforeEach(() => {
    worktreePath = mkdtempSync(join(tmpdir(), 'omc-cadence-cwd-'));
    execFileSync('git', ['init', '-q', worktreePath], { env: cleanEnv });
    sub = join(worktreePath, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'a.txt'), 'data');
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('stages nothing and exits 0 when the .hook-paused sentinel sits in the worktree root', async () => {
    await installPostToolUseHook(worktreePath, 'writer');
    await pauseHookViaSentinel(worktreePath);

    const run = spawnSync('/bin/sh', ['-c', hookCommand(worktreePath)], {
      cwd: sub,
      env: cleanEnv,
      encoding: 'utf-8',
    });

    expect(run.status).toBe(0);
    expect(trackedFiles()).not.toContain('sub/a.txt');
  });

  it('refuses to stage or commit when git rev-parse cannot resolve the git dir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-cadence-parse-fail-'));
    try {
      const main = join(root, 'main');
      mkdirSync(main);
      execFileSync('git', ['init', '-q', main], { env: cleanEnv });
      execFileSync('git', ['-C', main, 'config', 'user.name', 'Test'], { env: cleanEnv });
      execFileSync('git', ['-C', main, 'config', 'user.email', 'test@example.com'], { env: cleanEnv });
      writeFileSync(join(main, 'base.txt'), 'base\n');
      execFileSync('git', ['-C', main, 'add', 'base.txt'], { env: cleanEnv });
      execFileSync('git', ['-C', main, 'commit', '-qm', 'base'], { env: cleanEnv });
      const wt = join(root, 'linked');
      execFileSync('git', ['-C', main, 'worktree', 'add', '-q', '-b', 'linked', wt], { env: cleanEnv });
      await installPostToolUseHook(wt, 'worker');
      const rebaseDir = execFileSync('git', ['-C', wt, 'rev-parse', '--git-path', 'rebase-merge'], {
        encoding: 'utf-8',
        env: cleanEnv,
      }).trim();
      mkdirSync(resolve(wt, rebaseDir), { recursive: true });
      writeFileSync(join(wt, 'change.txt'), 'work\n');
      const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf-8', env: cleanEnv }).trim();
      const shimDir = join(root, 'shim');
      mkdirSync(shimDir);
      const marker = join(root, 'failed-once');
      const shim = join(shimDir, 'git');
      writeFileSync(shim, `#!/bin/sh\nif [ "$1" = "rev-parse" ] && [ "$2" = "--git-path" ] && [ "$3" = "rebase-merge" ] && [ ! -e '${marker}' ]; then\n  : > '${marker}'\n  exit 1\nfi\nexec '${realGit}' "$@"\n`);
      chmodSync(shim, 0o755);
      const before = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf-8', env: cleanEnv }).trim();
      const run = spawnSync('/bin/sh', ['-c', hookCommand(wt)], {
        cwd: wt,
        env: { ...cleanEnv, PATH: `${shimDir}:${cleanEnv.PATH ?? ''}` },
        encoding: 'utf-8',
      });
      expect(run.status).toBe(0);
      expect(existsSync(marker)).toBe(true);
      expect(execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf-8', env: cleanEnv }).trim()).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stages the subdirectory file when nothing is paused (positive control)', async () => {
    await installPostToolUseHook(worktreePath, 'writer');

    spawnSync('/bin/sh', ['-c', hookCommand(worktreePath)], {
      cwd: sub,
      env: cleanEnv,
      encoding: 'utf-8',
    });

    // The hook stages before it commits, so the file is tracked whether or not the commit succeeds.
    expect(trackedFiles()).toContain('sub/a.txt');
  });
});
