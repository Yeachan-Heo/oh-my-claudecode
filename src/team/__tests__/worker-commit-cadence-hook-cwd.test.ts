import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { installPostToolUseHook, pauseHookViaSentinel } from '../worker-commit-cadence.js';

// Runs the real auto-commit hook command with sh and git, with no mocks.

function hookCommand(worktreePath: string): string {
  const settings = JSON.parse(
    readFileSync(join(worktreePath, '.claude', 'settings.json'), 'utf-8'),
  ) as { hooks: { PostToolUse: Array<{ hooks: Array<{ command: string }> }> } };
  return settings.hooks.PostToolUse[0].hooks[0].command;
}

describe('auto-commit hook run from a subdirectory of the worktree', () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = mkdtempSync(join(tmpdir(), 'omc-cadence-cwd-'));
    execFileSync('git', ['init', '-q', worktreePath]);
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('stages nothing when the .hook-paused sentinel sits in the worktree root', async () => {
    await installPostToolUseHook(worktreePath, 'writer');
    await pauseHookViaSentinel(worktreePath);
    const sub = join(worktreePath, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'a.txt'), 'data');

    spawnSync('/bin/sh', ['-c', hookCommand(worktreePath)], { cwd: sub });

    const status = execFileSync(
      'git',
      ['-C', worktreePath, 'status', '--porcelain', '--untracked-files=all'],
      { encoding: 'utf-8' },
    );
    expect(status).toContain('?? sub/a.txt');
    expect(status).not.toMatch(/^[AMD] /m);
  });
});
