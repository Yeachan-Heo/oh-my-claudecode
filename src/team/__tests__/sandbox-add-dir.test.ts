import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildLaunchArgs } from '../model-contract.js';
import { teamStateRoot } from '../state-paths.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', ...args], { stdio: 'ignore' });

/** A repository with one commit, so the logs directory exists. */
function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'omc-add-dir-'));
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  return repo;
}

describe('workspace-write Codex workers can write outside their cwd', () => {
  it('leaves the launch arguments unchanged without a sandbox', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-add-dir-'));
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: root, leaderCwd: root }))
      .toEqual(['--dangerously-bypass-approvals-and-sandbox']);
  });

  it('grants the state root, the worktree git dir and the shared object, ref and log stores', () => {
    const repo = makeRepo();
    const worktree = join(mkdtempSync(join(tmpdir(), 'omc-add-dir-wt-')), 'wt');
    git(repo, 'worktree', 'add', '-q', worktree);
    const common = join(repo, '.git');
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: worktree, leaderCwd: repo, sandboxMode: 'workspace-write' }))
      .toEqual([
        '--sandbox', 'workspace-write', '--ask-for-approval', 'never',
        '--add-dir', teamStateRoot(repo, 't'),
        '--add-dir', join(common, 'worktrees', 'wt'),
        '--add-dir', join(common, 'objects'),
        '--add-dir', join(common, 'refs'),
        '--add-dir', join(common, 'logs'),
      ]);
  });

  it('grants the state root and the shared stores, but not the common git dir, to a plain repository subdirectory', () => {
    const repo = makeRepo();
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    const common = join(repo, '.git');
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: sub, leaderCwd: repo, sandboxMode: 'workspace-write' }))
      .toEqual([
        '--sandbox', 'workspace-write', '--ask-for-approval', 'never',
        '--add-dir', teamStateRoot(repo, 't'),
        '--add-dir', join(common, 'objects'),
        '--add-dir', join(common, 'refs'),
        '--add-dir', join(common, 'logs'),
      ]);
  });

  it('grants nothing extra when the state root and git dir lie inside cwd', () => {
    const root = makeRepo();
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: root, leaderCwd: root, sandboxMode: 'workspace-write' }))
      .toEqual(['--sandbox', 'workspace-write', '--ask-for-approval', 'never']);
  });
});
