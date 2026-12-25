import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildLaunchArgs } from '../model-contract.js';
import { teamStateRoot } from '../state-paths.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', ...args], { stdio: 'ignore' });

/** A repository under its real path, with one commit. */
function makeRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-add-dir-')));
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  return repo;
}

const WORKSPACE_WRITE = ['--sandbox', 'workspace-write', '--ask-for-approval', 'never'];

describe('workspace-write Codex workers', () => {
  it('leave the launch arguments unchanged without a sandbox', () => {
    const repo = makeRepo();
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: repo, leaderCwd: repo }))
      .toEqual(['--dangerously-bypass-approvals-and-sandbox']);
  });

  it('in a worktree grant only the team state root, and no git path', () => {
    const repo = makeRepo();
    const worktree = join(realpathSync(mkdtempSync(join(tmpdir(), 'omc-add-dir-wt-'))), 'wt');
    git(repo, 'worktree', 'add', '-q', worktree);
    const args = buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: worktree, leaderCwd: repo, sandboxMode: 'workspace-write' });
    expect(args).toEqual([...WORKSPACE_WRITE, '--add-dir', teamStateRoot(repo, 't')]);
    expect(args.filter((arg) => arg.includes('.git'))).toEqual([]);
  });

  it('from a repository subdirectory grant the team state root, and no git path', () => {
    const repo = makeRepo();
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    const args = buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: sub, leaderCwd: repo, sandboxMode: 'workspace-write' });
    expect(args).toEqual([...WORKSPACE_WRITE, '--add-dir', teamStateRoot(repo, 't')]);
    expect(args.filter((arg) => arg.includes('.git'))).toEqual([]);
  });

  it('grant nothing extra when the state root lies inside cwd', () => {
    const repo = makeRepo();
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: repo, leaderCwd: repo, sandboxMode: 'workspace-write' }))
      .toEqual(WORKSPACE_WRITE);
  });

  it('grant the state root when .omc is a symlink to a directory outside cwd', () => {
    const repo = makeRepo();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-add-dir-out-')));
    symlinkSync(outside, join(repo, '.omc'));
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: repo, leaderCwd: repo, sandboxMode: 'workspace-write' }))
      .toEqual([...WORKSPACE_WRITE, '--add-dir', teamStateRoot(repo, 't')]);
  });
});
