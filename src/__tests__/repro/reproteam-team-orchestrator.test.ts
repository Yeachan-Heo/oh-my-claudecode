// Reproduction tests for oh-my-claudecode findings in src/team/merge-orchestrator.ts
// and src/team/merge-coordinator.ts. Each `it` encodes the CORRECT behaviour and
// is expected to fail on the current origin/dev where the finding applies.
//
// Isolation: real git in a temp repo, HOME/CLAUDE_CONFIG_DIR redirected into the
// temp dir, no network, no tmux/claude/codex/docker binaries are invoked.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMergeOrchestrator, type OrchestratorConfig } from '../../team/merge-orchestrator.js';

let savedEnv: NodeJS.ProcessEnv;
let root: string;
let repo: string;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' });
}

beforeEach(() => {
  savedEnv = { ...process.env };
  root = mkdtempSync(join(tmpdir(), 'reproteam-orch-'));
  const home = join(root, 'home');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig');
  process.env.GIT_AUTHOR_NAME = 'Test';
  process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
  process.env.GIT_COMMITTER_NAME = 'Test';
  process.env.GIT_COMMITTER_EMAIL = 'test@example.com';
  delete process.env.OMC_STATE_DIR;
  process.env.OMC_RUNTIME_V2 = '1';

  repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-q', '-m', 'base']);
  git(repo, ['branch', 'feat/integration']);
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  rmSync(root, { recursive: true, force: true });
});

function config(): OrchestratorConfig {
  return {
    teamName: 'demo-team',
    repoRoot: repo,
    leaderBranch: 'feat/integration',
    cwd: repo,
    pollIntervalMs: 50,
    drainTimeoutMs: 500,
  };
}

describe('merge-orchestrator: auto-merge lifetime and cleanup', () => {
  it('[D215-N1] [D212-N1] the orchestrator poll timer keeps the process alive, so auto-merge runs after start', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    try {
      handle = await startMergeOrchestrator(config());
      const idx = spy.mock.calls.findIndex(([, ms]) => ms === 50);
      expect(idx).toBeGreaterThanOrEqual(0);
      const timer = spy.mock.results[idx]!.value as unknown as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(true);
    } finally {
      if (handle) await handle.drainAndStop();
      spy.mockRestore();
    }
  }, 30_000);

  it('[D05866] the merge=ours driver registered for auto-merge is removed when the orchestrator stops', async () => {
    const handle = await startMergeOrchestrator(config());
    await handle.drainAndStop();
    const probe = spawnSync('git', ['config', '--get', 'merge.ours.driver'], {
      cwd: repo,
      encoding: 'utf-8',
    });
    expect(probe.status).not.toBe(0);
  }, 30_000);
});
