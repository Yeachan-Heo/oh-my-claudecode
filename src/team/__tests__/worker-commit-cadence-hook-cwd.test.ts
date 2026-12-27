import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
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
