import { afterEach, beforeEach, vi, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createGitFixture, orchestratorEventLogPath, readEventLog, type GitFixture } from './git-fixture.js';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../../merge-orchestrator.js';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

const KEPT_COMMITS = 'refs/omc/auto-merge/';

/** The refs with which auto-merge keeps commits from being pruned. */
export function keptCommitRefsIn(repoRoot: string): string[] {
  return git(repoRoot, 'for-each-ref', '--format=%(refname)', KEPT_COMMITS).split('\n').filter(Boolean);
}

/** Someone removed those refs, so Git can prune the commits. */
export function removeKeptCommitRefs(repoRoot: string): void {
  for (const ref of keptCommitRefsIn(repoRoot)) git(repoRoot, 'update-ref', '-d', ref);
  for (const ref of git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/omc/team-merge/')
    .split('\n').filter(Boolean)) git(repoRoot, 'update-ref', '-d', ref);
}

export function useMergeFixture(options: { objectFormat?: 'sha1' | 'sha256'; workerCount?: number; repoDir?: string } = {}) {
  let fixture: GitFixture;
  let config: OrchestratorConfig;
  let active: OrchestratorHandle | undefined;

  async function start(): Promise<OrchestratorHandle> {
    active = await startMergeOrchestrator(config);
    return active;
  }

  async function drain(handle: OrchestratorHandle) {
    const result = await handle.drainAndStop();
    active = undefined;
    return result;
  }

  function ancestryStatus(sha: string, descendant = `refs/heads/${fixture.leaderBranch}`): number | null {
    return spawnSync('git', [
      'merge-base', '--is-ancestor', sha, descendant,
    ], { cwd: fixture.repoRoot }).status;
  }

  function events() {
    return readEventLog(orchestratorEventLogPath(fixture.repoRoot, fixture.teamName));
  }

  function commit(cwd: string, path: string, content: string): string {
    writeFileSync(join(cwd, path), content);
    git(cwd, 'add', '--', path);
    git(cwd, 'commit', '-m', 'Update ' + path);
    return git(cwd, 'rev-parse', 'HEAD');
  }

  function leaderPolicy(): string {
    const policy = join(config.repoRoot, '.git', 'leader-policy');
    git(config.repoRoot, 'config', `includeIf.onbranch:${config.leaderBranch}.path`, policy);
    return policy;
  }

  function installGitHook(name: string, command: string, ...scope: string[]): string {
    const hooks = join(config.repoRoot, 'fixture-hooks');
    mkdirSync(hooks);
    git(config.repoRoot, 'config', ...scope, 'core.hooksPath', hooks);
    const path = join(hooks, name);
    writeFileSync(path, ['#!/bin/sh', command, 'exit 0', ''].join('\n'), { mode: 0o755 });
    return path;
  }

  beforeEach(async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({
      workerCount: 2,
      teamName: `restart-${randomUUID()}`,
      keepLeaderBranchCheckedOut: true,
      ...options,
    });
    const { teamName, leaderBranch } = fixture;
    const repoRoot = realpathSync(fixture.repoRoot);
    config = { teamName, repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 60_000 };
  });

  afterEach(async () => {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture.cleanup();
    }
  });

  return {
    get fixture() { return fixture; },
    get config() { return config; },
    start, drain, ancestryStatus, events, commit, leaderPolicy, installGitHook,
  };
}

/** Runs `action` while every Git command (or only the first) that starts with these arguments fails like an unreadable repository. */
export async function withFailingGit(repoRoot: string, prefix: string, action: () => Promise<void>, firstOnly = false): Promise<void> {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
  const shimDir = join(repoRoot, '..', 'failing-git');
  const failed = join(shimDir, 'failed');
  mkdirSync(shimDir);
  writeFileSync(join(shimDir, 'git'), [
    '#!/bin/sh',
    `case "$*" in ${prefix.replace(/ /g, '\\ ')}*) ${firstOnly ? `[ ! -e '${failed}' ] || exec '${realGit}' "$@"; ` : ''}: > '${failed}'; echo 'simulated read failure' >&2; exit 128;; esac`,
    `exec '${realGit}' "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  const originalPath = process.env.PATH ?? '';
  vi.stubEnv('PATH', `${shimDir}:${originalPath}`);
  try {
    await action();
  } finally {
    vi.stubEnv('PATH', originalPath);
  }
  expect(existsSync(failed)).toBe(true);
}
