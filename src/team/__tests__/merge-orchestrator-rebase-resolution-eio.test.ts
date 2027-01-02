// Regression: one failed read while a finished rebase is checked must not lose the worker's base.

import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  kind: '', ref: '', failAt: 0, reads: 0,
  hit(kind: string) {
    if (this.kind !== kind) return;
    this.reads += 1;
    if (this.reads === this.failAt) {
      throw Object.assign(new Error(`EIO: injected ${kind} read failure`), { code: 'EIO' });
    }
  },
}));

async function withGitReadFault(importOriginal: () => Promise<unknown>) {
  const actual = await importOriginal() as typeof import('node:child_process');
  const realExecFileSync = actual.execFileSync;
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof realExecFileSync>) => {
      const [command, commandArgs] = args as [string, string[] | undefined];
      if (command === 'git' && commandArgs?.[0] === 'rev-parse' && commandArgs[1] === fault.ref) fault.hit('leader');
      if (command === 'git' && commandArgs?.[0] === 'merge-base' && commandArgs[1] === '--is-ancestor') fault.hit('ancestry');
      return realExecFileSync(...args);
    }) as typeof realExecFileSync,
  };
}
vi.mock('node:child_process', withGitReadFault);
vi.mock('child_process', withGitReadFault);

async function withReflogReadFault(importOriginal: () => Promise<unknown>) {
  const actual = await importOriginal() as typeof import('node:fs');
  const realReadFileSync = actual.readFileSync;
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof realReadFileSync>) => {
      if (/[\\/]logs[\\/]HEAD$/.test(String(args[0]))) fault.hit('reflog');
      return realReadFileSync(...args);
    }) as typeof realReadFileSync,
  };
}
vi.mock('node:fs', withReflogReadFault);
vi.mock('fs', withReflogReadFault);

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('a finished rebase keeps its base through a failed read', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    fault.kind = '';
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture?.cleanup();
    }
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, GIT_EDITOR: 'true' },
    }).trim();
  }

  it.each(
    ['fan-out', 'worker', 'worker onto a foreign branch'].flatMap(starter => (['on', 'off'] as const).flatMap(reflogs => [
      ...[1, 2, 3, 4].map(failAt => [starter, reflogs, 'leader', failAt] as const),
      ...[1, 2, 3, 4, 5].map(failAt => [starter, reflogs, 'ancestry', failAt] as const),
      [starter, reflogs, 'reflog', 1] as const,
    ])),
  )('settles a rebase started by the %s with reflogs %s when %s read %i fails', async (starter, reflogs, kind, failAt) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `rebase-eio-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 2, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    if (reflogs === 'off') {
      git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
      for (const cwd of [repoRoot, ...fixture.workers.map(entry => entry.worktreePath)]) {
        const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
        rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
      }
    }
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId: randomUUID(),
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    active = handle;
    const [peer, worker] = fixture.workers;
    const foreign = starter === 'worker onto a foreign branch';
    if (starter === 'fan-out') {
      await handle.registerWorker(peer.name, base);
      await handle.registerWorker(worker.name, base);
      await fixture.commitFile(peer.name, 'shared.txt', 'peer\n');
      await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
      await handle.pollOnce();
    } else {
      await handle.registerWorker(worker.name, base);
      await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');
      if (foreign) git(repoRoot, 'checkout', '-q', '-b', 'foreign');
      writeFileSync(join(repoRoot, 'shared.txt'), 'leader\n');
      git(repoRoot, 'add', 'shared.txt');
      git(repoRoot, 'commit', '-q', '-m', 'leader work');
      if (foreign) git(repoRoot, 'checkout', '-q', fixture.leaderBranch);
      expect(() => git(worker.worktreePath, 'rebase', foreign ? 'foreign' : fixture.leaderBranch)).toThrow();
      await handle.pollOnce();
    }
    expect(git(worker.worktreePath, 'status')).toContain('rebase in progress');
    if (foreign) {
      git(worker.worktreePath, 'rebase', '--abort');
      await fixture.commitFile(worker.name, 'later.txt', 'later\n');
    } else {
      writeFileSync(join(worker.worktreePath, 'shared.txt'), 'resolved\n');
      git(worker.worktreePath, 'add', 'shared.txt');
      git(worker.worktreePath, 'rebase', '--continue');
    }
    const resolved = fixture.getBranchSha(worker.branch);
    // A conflict-resolved rewrite changes the commit's patch, so without a HEAD reflog only a rebase onto a foreign
    // branch (aborted before the later commit) still has copy evidence.
    const merges = reflogs === 'on' || starter === 'worker onto a foreign branch';

    Object.assign(fault, { kind, ref: `refs/heads/${fixture.leaderBranch}`, failAt, reads: 0 });
    await handle.pollOnce();
    expect(fault.reads).toBeGreaterThanOrEqual(failAt);
    fault.kind = '';
    for (let poll = 0; poll < 5; poll += 1) await handle.pollOnce();

    if (merges) {
      expect(() => git(repoRoot, 'merge-base', '--is-ancestor', resolved, fixture.leaderBranch)).not.toThrow();
    } else {
      expect(() => git(repoRoot, 'merge-base', '--is-ancestor', resolved, fixture.leaderBranch)).toThrow();
    }
  }, 30_000);
});
