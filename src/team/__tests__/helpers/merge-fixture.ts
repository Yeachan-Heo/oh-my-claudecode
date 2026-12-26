import { vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../../merge-orchestrator.js';
import { createGitFixture, orchestratorEventLogPath, readEventLog, type GitFixture } from './git-fixture.js';

export function createMergeFixture() {
  let fixture: GitFixture;
  let config: OrchestratorConfig;
  let active: OrchestratorHandle | undefined;

  async function setup() {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({
      workerCount: 2,
      teamName: `restart-${randomUUID()}`,
      keepLeaderBranchCheckedOut: true,
    });
    const { teamName, leaderBranch } = fixture;
    const repoRoot = realpathSync(fixture.repoRoot);
    config = { teamName, repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 60_000 };
    const persistedPath = join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json');
    return { fixture, config, persistedPath };
  }

  async function cleanup() {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture.cleanup();
    }
  }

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

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function commit(cwd: string, path: string, content: string): string {
    writeFileSync(join(cwd, path), content);
    git(cwd, 'add', '--', path);
    git(cwd, 'commit', '-m', 'Update ' + path);
    return git(cwd, 'rev-parse', 'HEAD');
  }

  function installGitHook(name: string, command: string, configFile?: string): string {
    const hooks = join(config.repoRoot, 'fixture-hooks');
    mkdirSync(hooks, { recursive: true });
    git(config.repoRoot, 'config', ...(configFile ? ['--file', configFile] : []), 'core.hooksPath', hooks);
    const path = join(hooks, name);
    writeFileSync(path, ['#!/bin/sh', command, 'exit 0', ''].join('\n'), { mode: 0o755 });
    return path;
  }

  return { setup, cleanup, start, drain, ancestryStatus, events, git, commit, installGitHook };
}

export function hasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
  if (process.platform !== 'linux') return false;
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat[stat.lastIndexOf(')') + 2] === 'Z';
}
