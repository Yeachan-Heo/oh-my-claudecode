import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildLaunchArgs } from '../model-contract.js';
import { teamStateRoot } from '../state-paths.js';

describe('workspace-write Codex workers can write outside their cwd', () => {
  it('leaves the launch arguments unchanged without a sandbox', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-add-dir-'));
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: root, leaderCwd: root }))
      .toEqual(['--dangerously-bypass-approvals-and-sandbox']);
  });

  it('grants the team state root and the git common dir to a worktree worker', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-add-dir-'));
    execFileSync('git', ['init', '-q', root]);
    const worktree = join(root, 'wt');
    mkdirSync(worktree);
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: worktree, leaderCwd: root, sandboxMode: 'workspace-write' }))
      .toEqual([
        '--sandbox', 'workspace-write', '--ask-for-approval', 'never',
        '--add-dir', teamStateRoot(root, 't'), '--add-dir', join(root, '.git'),
      ]);
  });

  it('grants nothing extra when the state root lies inside cwd', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-add-dir-'));
    execFileSync('git', ['init', '-q', root]);
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: root, leaderCwd: root, sandboxMode: 'workspace-write' }))
      .toEqual(['--sandbox', 'workspace-write', '--ask-for-approval', 'never']);
  });
});
