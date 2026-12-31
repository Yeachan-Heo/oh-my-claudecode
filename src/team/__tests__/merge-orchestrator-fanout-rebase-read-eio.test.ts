// Regression: a failed rebase-file read during a conflicting fan-out must be retried.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  file: '',
  mode: '' as '' | 'throw' | 'return',
  value: '',
  hits: 0,
}));

async function withRebaseFileReadFault(importOriginal: () => Promise<unknown>) {
  const actual = await importOriginal() as typeof import('node:fs');
  const realReadFileSync = actual.readFileSync;
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof realReadFileSync>) => {
      const path = String(args[0]);
      if (fault.file && (path.endsWith(`/rebase-merge/${fault.file}`) || path.endsWith(`\\rebase-merge\\${fault.file}`))) {
        fault.hits += 1;
        if (fault.mode === 'throw') {
          throw Object.assign(new Error(`EIO: injected ${fault.file} read failure`), { code: 'EIO' });
        }
        if (fault.mode === 'return') return fault.value;
      }
      return realReadFileSync(...args);
    }) as typeof realReadFileSync,
  };
}
vi.mock('node:fs', withRebaseFileReadFault);
vi.mock('fs', withRebaseFileReadFault);

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('a fan-out rebase conflict keeps a failed file read retryable', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    fault.file = '';
    fault.mode = '';
    fault.value = '';
    fault.hits = 0;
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

  async function startFanOutConflict() {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `fanout-read-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 2, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const trigger = fixture.workers[0]!;
    const other = fixture.workers[1]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    for (const cwd of [repoRoot, trigger.worktreePath, other.worktreePath]) {
      const log = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
      rmSync(isAbsolute(log) ? log : join(cwd, log), { force: true });
    }
    const base = fixture.getBranchSha(leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker(trigger.name, base);
    await owner.registerWorker(other.name, base);
    writeFileSync(join(trigger.worktreePath, 'shared.txt'), 'trigger\n');
    writeFileSync(join(trigger.worktreePath, 'other.txt'), 'other\n');
    git(trigger.worktreePath, 'add', 'shared.txt', 'other.txt');
    git(trigger.worktreePath, 'commit', '-q', '-m', 'trigger work');
    await fixture.commitFile(other.name, 'shared.txt', 'other worker\n');
    const statePath = join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json');
    const finish = (): string => {
      writeFileSync(join(other.worktreePath, 'shared.txt'), 'resolved\n');
      git(other.worktreePath, 'add', 'shared.txt');
      git(other.worktreePath, 'rebase', '--continue');
      return fixture.getBranchSha(other.branch);
    };
    const startSuccessor = async (): Promise<OrchestratorHandle> => {
      const successor = await startMergeOrchestrator(config);
      active = successor;
      await successor.registerWorker(other.name);
      await successor.registerWorker(trigger.name);
      for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
      return successor;
    };
    const inLeader = (sha: string): boolean => git(repoRoot, 'branch', '--contains', sha, '--format=%(refname:short)')
      .split('\n').includes(leaderBranch);
    return { repoRoot, leaderBranch, other, base, owner, statePath, finish, startSuccessor, inLeader };
  }

  it.each(['onto', 'orig-head'] as const)(
    'holds a finished fan-out rebase whose resolution changed the commit after a later healthy poll persists a failed read of %s',
    async (file) => {
      const { other, owner, statePath, finish, startSuccessor, inLeader } = await startFanOutConflict();
      fault.file = file;
      fault.mode = 'throw';
      await owner.pollOnce();
      expect(fault.hits).toBeGreaterThan(0);
      expect(git(other.worktreePath, 'status')).toContain('rebase in progress');

      fault.mode = '';
      await owner.pollOnce();
      const persisted = JSON.parse(readFileSync(statePath, 'utf-8')) as {
        verified?: { retiredBases?: Record<string, Record<string, unknown>> };
      };
      expect(persisted.verified?.retiredBases?.[other.name]).toMatchObject({ kind: 'rebase', observed: true });

      const target = fixture.getBranchSha(fixture.leaderBranch);
      await owner.drainAndStop({ handOff: true });
      active = undefined;
      const resolved = finish();
      await startSuccessor();
      expect(inLeader(resolved)).toBe(false);
      expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(target);
    },
    30_000,
  );

  it.each(['onto', 'orig-head'] as const)(
    'never merges on a guess when the %s file stays unreadable',
    async (file) => {
      const { leaderBranch, owner, finish, startSuccessor, inLeader } = await startFanOutConflict();
      fault.file = file;
      fault.mode = 'throw';
      await owner.pollOnce();
      expect(fault.hits).toBeGreaterThan(0);
      const target = fixture.getBranchSha(leaderBranch);
      await owner.pollOnce();
      const resolved = finish();
      for (let poll = 0; poll < 3; poll += 1) await owner.pollOnce();

      expect(inLeader(resolved)).toBe(false);
      expect(fixture.getBranchSha(leaderBranch)).toBe(target);

      await owner.drainAndStop({ handOff: true });
      active = undefined;
      await startSuccessor();
      expect(inLeader(resolved)).toBe(false);
      expect(fixture.getBranchSha(leaderBranch)).toBe(target);
    },
    30_000,
  );

  it.each(['', 'onto', 'orig-head'])(
    'keeps an aborted fan-out rebase unmerged after a leader rewind, failed read: "%s"',
    async (file) => {
      const { repoRoot, base, other, owner, startSuccessor, inLeader } = await startFanOutConflict();
      const original = fixture.getBranchSha(other.branch);
      fault.file = file;
      fault.mode = file ? 'throw' : '';
      await owner.pollOnce();
      if (file) expect(fault.hits).toBeGreaterThan(0);
      expect(git(other.worktreePath, 'status')).toContain('rebase in progress');

      git(repoRoot, 'reset', '-q', '--hard', base);
      fault.mode = '';
      await owner.pollOnce();
      git(other.worktreePath, 'rebase', '--abort');
      for (let poll = 0; poll < 3; poll += 1) await owner.pollOnce();
      expect(inLeader(original)).toBe(false);

      await owner.drainAndStop({ handOff: true });
      active = undefined;
      await startSuccessor();
      expect(inLeader(original)).toBe(false);
    },
    30_000,
  );

  it('does not accept a target when orig-head stops matching the worker commit', async () => {
    const { base, owner, finish, startSuccessor, inLeader } = await startFanOutConflict();
    fault.file = 'onto';
    fault.mode = 'throw';
    await owner.pollOnce();
    expect(fault.hits).toBeGreaterThan(0);

    fault.file = 'orig-head';
    fault.mode = 'return';
    fault.value = `${base}\n`;
    await owner.pollOnce();

    await owner.drainAndStop({ handOff: true });
    active = undefined;
    fault.mode = '';
    const resolved = finish();
    await startSuccessor();
    expect(inLeader(resolved)).toBe(false);
  }, 30_000);
});
