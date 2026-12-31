import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertSandboxAllowsWorktreeFlow, buildLaunchArgs } from '../model-contract.js';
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

const WORKSPACE_WRITE = ['--sandbox', 'workspace-write', '--ask-for-approval', 'never', '-c', 'check_for_update_on_startup=false'];

describe('workspace-write Codex workers', () => {
  it('leave the launch arguments unchanged without a sandbox', () => {
    const repo = makeRepo();
    expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: repo, leaderCwd: repo }))
      .toEqual(['--dangerously-bypass-approvals-and-sandbox', '-c', 'check_for_update_on_startup=false']);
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

describe('assertSandboxAllowsWorktreeFlow', () => {
  const sandboxed: Parameters<typeof assertSandboxAllowsWorktreeFlow>[0] = { agentType: 'codex', sandboxMode: 'workspace-write', hasWorktree: true, prFlow: false, stackBase: false };

  const allowed: Array<[string, Partial<typeof sandboxed>]> = [
    ['no sandbox', { sandboxMode: undefined, prFlow: true, stackBase: true }],
    ['a blank sandbox', { sandboxMode: '  ', prFlow: true, stackBase: true }],
    ['no worktree', { hasWorktree: false, prFlow: true, stackBase: true }],
    ['both switches off, so auto-merge alone', {}],
    ['a non-Codex worker', { agentType: 'claude' as const, prFlow: true, stackBase: true }],
  ];
  it.each(allowed)('allows %s', (_label, override) => {
    expect(() => assertSandboxAllowsWorktreeFlow({ ...sandboxed, ...override })).not.toThrow();
  });

  it('refuses the PR flow under a sandbox and names both switches', () => {
    expect(() => assertSandboxAllowsWorktreeFlow({ ...sandboxed, prFlow: true }))
      .toThrow('OMC_SANDBOX_MODE=workspace-write cannot run a worktree worker under OMC_TEAM_PR_FLOW=1');
  });

  it('refuses the stacked base under a sandbox', () => {
    expect(() => assertSandboxAllowsWorktreeFlow({ ...sandboxed, stackBase: true }))
      .toThrow('cannot run a worktree worker under OMC_TEAM_STACK_BASE=1');
  });

  it('refuses both switches together and says what to unset', () => {
    expect(() => assertSandboxAllowsWorktreeFlow({ ...sandboxed, prFlow: true, stackBase: true }))
      .toThrow('under OMC_TEAM_PR_FLOW=1 and OMC_TEAM_STACK_BASE=1: ');
    expect(() => assertSandboxAllowsWorktreeFlow({ ...sandboxed, prFlow: true, stackBase: true }))
      .toThrow('Unset OMC_SANDBOX_MODE, or unset OMC_TEAM_PR_FLOW=1 and OMC_TEAM_STACK_BASE=1; auto-merge alone is allowed.');
  });
});
