// src/team/__tests__/auto-merge-restart.test.ts
//
// Integration tests for M6: restart recovery.
// Uses real git via git-fixture helper.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';

import {
  createGitFixture,
  orchestratorEventLogPath,
  readEventLog,
  type GitFixture,
} from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  recoverFromRestart,
  type OrchestratorConfig,
  type OrchestratorHandle,
} from '../merge-orchestrator.js';
import { recoverDrainReservation } from '../drain-git.js';
import { atomicWriteJson } from '../fs-utils.js';
import { createWorkerWorktree } from '../git-worktree.js';

describe('M6: restart recovery', () => {
  let fixture: GitFixture;
  let config: OrchestratorConfig;
  let persistedPath: string;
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

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function hasExited(pid: number): boolean {
    try {
      process.kill(pid, 0);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
    if (process.platform !== 'linux') return false;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(')') + 2] === 'Z';
  }

  function commit(cwd: string, path: string, content: string): string {
    writeFileSync(join(cwd, path), content);
    git(cwd, 'add', '--', path);
    git(cwd, 'commit', '-m', 'Update ' + path);
    return git(cwd, 'rev-parse', 'HEAD');
  }

  function savedState() {
    return JSON.parse(readFileSync(persistedPath, 'utf-8')) as { lastShas: Record<string, string> };
  }

  function installGitHook(name: string, command: string, configFile?: string): string {
    const hooks = join(config.repoRoot, 'fixture-hooks');
    mkdirSync(hooks);
    git(config.repoRoot, 'config', ...(configFile ? ['--file', configFile] : []), 'core.hooksPath', hooks);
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
    });
    const { teamName, leaderBranch } = fixture;
    const repoRoot = realpathSync(fixture.repoRoot);
    config = { teamName, repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 60_000 };
    persistedPath = join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json');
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

  it('recoverFromRestart delivers orphan-rebase mailbox to affected worker', async () => {
    // Simulate an orphaned rebase state for worker-1 using the real gitdir
    // path. In a real git worktree `.git` remains a file.
    const rebaseDir = fixture.createRebaseState('worker-1');
    expect(readFileSync(join(fixture.workers[0].worktreePath, '.git'), 'utf-8')).toMatch(/^gitdir:/);
    expect(existsSync(join(fixture.workers[0].worktreePath, '.git', 'rebase-merge'))).toBe(false);
    expect(existsSync(rebaseDir)).toBe(true);

    const result = await recoverFromRestart(config);

    // Should detect the orphaned rebase
    expect(result.orphanedRebases).toContain('worker-1');

    // Worker-1 should have received a recovery message
    const workerInboxPath = join(
      fixture.repoRoot,
      '.omc', 'state', 'team', fixture.teamName,
      'workers', 'worker-1', 'inbox.md',
    );
    expect(existsSync(workerInboxPath)).toBe(true);
    const inboxContent = readFileSync(workerInboxPath, 'utf-8');
    expect(inboxContent).toContain('Runtime restart recovery');
    expect(inboxContent).toContain('mid-rebase');
  });

  it('leaves a standalone git am conflict out of rebase recovery', async () => {
    const incoming = await fixture.commitFile('worker-1', 'README.md', '# incoming patch\n');
    const worker = fixture.workers[1];
    await fixture.commitFile(worker.name, 'README.md', '# competing worker edit\n');
    const patch = execFileSync('git', ['format-patch', '-1', '--stdout', incoming], {
      cwd: config.repoRoot,
    });
    const apply = spawnSync('git', ['am', '-3'], { cwd: worker.worktreePath, input: patch, stdio: 'pipe' });
    expect(apply.status).toBeGreaterThan(0);
    const applyingPath = execFileSync('git', ['rev-parse', '--git-path', 'rebase-apply/applying'], {
      cwd: worker.worktreePath, encoding: 'utf-8',
    }).trim();
    expect(existsSync(applyingPath)).toBe(true);
    expect(execFileSync('git', ['status', '--porcelain'], {
      cwd: worker.worktreePath, encoding: 'utf-8',
    })).toMatch(/^UU README\.md$/m);
    expect((await recoverFromRestart(config)).orphanedRebases).toEqual([]);
  });

  it('recoverFromRestart loads persisted SHA state and records recovery', async () => {
    const worker1Sha = fixture.getBranchSha(fixture.workers[0].branch);
    const worker2Sha = fixture.getBranchSha(fixture.workers[1].branch);

    atomicWriteJson(persistedPath, {
      lastShas: {
        'worker-1': worker1Sha,
        'worker-2': worker2Sha,
      },
    });

    const result = await recoverFromRestart(config);

    expect(result.persistedShasLoaded).toBe(2);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'restart_recovery' }));
  });

  it('falls back gracefully when persisted state file is absent', async () => {
    // No auto-merge-state.json exists — should not throw
    const result = await recoverFromRestart(config);
    expect(result.persistedShasLoaded).toBe(0);
    expect(result.orphanedRebases).toEqual([]);
  });

  it('reports the same conflicted worker commit before and after restarting', async () => {
    const initial = await start();
    await initial.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'README.md', '# worker edit\n');
    writeFileSync(join(fixture.repoRoot, 'README.md'), '# leader edit\n');
    execFileSync('git', ['commit', '-m', 'Leader edit', '--', 'README.md'], {
      cwd: fixture.repoRoot, stdio: 'pipe',
    });

    const unmerged = [{ workerName: 'worker-1', reason: 'merge-conflict' }];
    expect(await drain(initial)).toEqual({ unmerged });
    expect(ancestryStatus(sha)).toBe(1);
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8'))).toMatchObject({
      lastShas: { 'worker-1': sha },
    });

    const restarted = await start();
    await restarted.registerWorker('worker-1');
    await restarted.pollOnce();
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
    const restartedDrain = await drain(restarted);
    expect(fixture.getBranchSha(fixture.workers[0].branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(restartedDrain).toEqual({ unmerged });
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
  });

  it.each(['poll', 'drain', 'restart'])('uses the current leader merge attributes during %s even with driver diagnostics', async (mode) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const initial = await start();
    await initial.registerWorker(worker.name);
    if (mode === 'restart') expect(await drain(initial)).toEqual({ unmerged: [] });

    const workerSha = await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');
    commit(repoRoot, 'README.md', '# leader edit\n');
    const merger = initial.getState().mergerWorktreePath;
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    git(merger, 'config', 'extensions.worktreeConfig', 'true');
    git(merger, 'config', '--worktree', `includeIf.gitdir:${dir}.path`, 'merge.conf');
    git(merger, 'config', '--file', join(dir, 'merge.conf'), 'merge.keep-leader.driver', 'echo merge-diagnostic && true');
    const leaderSha = commit(repoRoot, '.gitattributes', 'README.md merge=keep-leader\n');
    expect(ancestryStatus(workerSha)).toBe(1);

    if (mode === 'restart') {
      const restarted = await start();
      await restarted.registerWorker(worker.name);
      expect(await drain(restarted)).toEqual({
        unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
      });
      expect(fixture.getBranchSha(leaderBranch)).toBe(leaderSha);
      expect(fixture.getBranchSha(worker.branch)).toBe(workerSha);
      expect(ancestryStatus(workerSha)).toBe(1);
      return;
    }

    if (mode === 'poll') {
      await initial.pollOnce();
      expect(ancestryStatus(workerSha)).toBe(0);
    }
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(ancestryStatus(workerSha)).toBe(0);
    expect(git(repoRoot, 'show', `${leaderBranch}:README.md`)).toBe('# leader edit');
  });

  it.each(['current', 'stale'])('skips a repeated merge with a %s observation on disk', async (state) => {
    const initial = await start();
    await initial.registerWorker('worker-1');
    await initial.pollOnce();
    expect(events()).toEqual([]);
    const baseSha = fixture.getBranchSha(fixture.leaderBranch);

    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    await initial.registerWorker('worker-1');
    await initial.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });
    const mergedHead = fixture.getBranchSha(fixture.leaderBranch);
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);

    if (state === 'stale') {
      // Recreate the older disk view of a worker whose Git merge survived.
      atomicWriteJson(persistedPath, { lastShas: { 'worker-1': baseSha } });
    }
    const restarted = await start();
    await restarted.registerWorker('worker-1');
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(mergedHead);
    expect(ancestryStatus(sha)).toBe(0);
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
  });

  it('preserves an initialized submodule that lags the leader gitlink during drain', async () => {
    const { repoRoot } = config;
    const source = join(repoRoot, '..', 'library');
    git(repoRoot, 'clone', '--local', repoRoot, source);
    git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org',
      'commit', '--no-gpg-sign', '--allow-empty', '-m', 'Library update');
    const next = git(source, 'rev-parse', 'HEAD');
    git(repoRoot, '-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'lib');
    git(join(repoRoot, 'lib'), 'checkout', '--detach', 'HEAD^');
    git(repoRoot, 'add', 'lib');
    git(repoRoot, 'commit', '-m', 'Add library submodule');
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    git(merger, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', 'lib');
    git(merger, 'config', 'submodule.recurse', 'true');
    const submodule = join(merger, 'lib');
    const pointer = join(submodule, '.git');
    const original = readFileSync(pointer, 'utf-8');
    const head = git(submodule, 'rev-parse', 'HEAD');
    expect(head).not.toBe(next);
    git(join(repoRoot, 'lib'), 'checkout', '--detach', next);
    git(repoRoot, 'commit', '-m', 'Advance leader gitlink', '--', 'lib');

    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'rev-parse', 'HEAD:lib')).toBe(next);
    expect(git(merger, 'config', '--bool', 'submodule.recurse')).toBe('true');
    expect(readFileSync(pointer, 'utf-8')).toBe(original);
    expect(git(submodule, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('respects the merger sparse checkout when draining new files', async () => {
    commit(config.repoRoot, '.gitattributes', 'skip/new.bin filter=excluded\n');
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    git(merger, 'sparse-checkout', 'set', '--cone', 'keep');
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'keep/in.txt', 'included\n');
    const sha = await fixture.commitFile('worker-1', 'skip/new.bin', 'excluded\n');
    git(merger, 'config', 'filter.excluded.smudge', 'touch smudge-called; exit 1');
    git(merger, 'config', 'filter.excluded.required', 'true');

    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(existsSync(join(merger, 'smudge-called'))).toBe(false);
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(merger, 'show', 'HEAD:skip/new.bin')).toBe('excluded');
    expect(git(merger, 'ls-files', '-t', '--', 'skip/new.bin')).toBe('S skip/new.bin');
    expect(existsSync(join(merger, 'skip', 'new.bin'))).toBe(false);
    expect(readFileSync(join(merger, 'keep', 'in.txt'), 'utf-8').trim()).toBe('included');
  });

  it('fetches leader objects without updating remote-tracking refs during drain', async () => {
    const { repoRoot, leaderBranch } = config;
    const origin = join(repoRoot, '..', 'origin');
    const tracking = 'refs/remotes/origin/' + leaderBranch;
    const base = fixture.getBranchSha(leaderBranch);
    git(repoRoot, 'clone', '--local', repoRoot, origin);
    git(origin, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org',
      'commit', '--no-gpg-sign', '--allow-empty', '-m', 'Remote-only commit');
    const remoteSha = git(origin, 'rev-parse', 'HEAD');
    expect(() => git(repoRoot, 'cat-file', '-e', remoteSha)).toThrow();
    git(repoRoot, 'remote', 'add', 'origin', origin);
    git(repoRoot, 'update-ref', tracking, base);
    git(repoRoot, 'config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/mirror/*');

    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'cat-file', '-t', remoteSha)).toBe('commit');
    expect(ancestryStatus(remoteSha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', tracking)).toBe(base);
    expect(git(repoRoot, 'for-each-ref', 'refs/mirror')).toBe('');
  });

  it.each(['split', 'full'])('reuses the merger with split index enabled and an initially %s index', async (state) => {
    git(config.repoRoot, 'config', 'core.splitIndex', String(state === 'split'));
    const initial = await start();
    const merger = initial.getState().mergerWorktreePath;
    if (state === 'split') git(merger, 'update-index', '--split-index');
    const shared = git(merger, 'rev-parse', '--path-format=absolute', '--shared-index-path');
    if (state === 'split') {
      expect(existsSync(shared)).toBe(true);
    } else {
      expect(shared).toBe('');
      git(merger, 'config', 'core.splitIndex', 'true');
    }

    for (const round of ['first', 'second']) {
      const handle = round === 'first' ? initial : await start();
      await handle.registerWorker('worker-1');
      const sha = await fixture.commitFile('worker-1', 'worker.txt', round + '\n');
      expect(await drain(handle)).toEqual({ unmerged: [] });
      expect(ancestryStatus(sha)).toBe(0);
      expect(git(merger, 'ls-files', '--stage')).toContain('worker.txt');
      expect(git(merger, 'diff', '--cached', '--name-only', 'HEAD')).toBe('');
      expect(git(merger, 'config', '--bool', 'core.splitIndex')).toBe('true');
    }
  });

  it.each(['index', 'ORIG_HEAD'])('preserves a merger %s lock held before drain', async (name) => {
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'pending.txt', 'pending work\n');
    const merger = handle.getState().mergerWorktreePath;
    const lock = join(git(merger, 'rev-parse', '--absolute-git-dir'), name + '.lock');
    writeFileSync(lock, 'other writer', { flag: 'wx' });
    const result = await drain(handle);
    expect(readFileSync(lock, 'utf-8')).toBe('other writer');
    expect(result).toEqual({ unmerged: [{ workerName: 'worker-1', reason: 'git-error' }] });
    expect(ancestryStatus(sha)).toBe(1);
    rmSync(lock);
    const retry = await start();
    await retry.registerWorker('worker-1', base);
    expect(await drain(retry)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('preserves checkout hooks and respects a prepared leader update veto during drain', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'pending.txt', 'pending work\n');
    const hook = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] || exit 0',
      'while read -r old new name; do',
      `  if [ "$name" = "refs/heads/${config.leaderBranch}" ] && [ "$old" != "$new" ]; then`,
      '    touch "$0.veto"',
      '    exit 1',
      '  fi',
      'done',
    ].join('\n'));
    const checkout = join(config.repoRoot, 'fixture-hooks', 'post-checkout');
    writeFileSync(checkout, '#!/bin/sh\ntouch "$0.called"\n', { mode: 0o755 });

    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: 'worker-1', reason: 'git-error' }] });
    expect(existsSync(checkout + '.called')).toBe(true);
    expect(existsSync(hook + '.veto')).toBe(true);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it.runIf(process.platform === 'linux')('reclaims a zombie-only Git group but preserves a live one', async () => {
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    await drain(handle);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/' + config.leaderBranch;
    const name = 'omc-drain-ABC123';
    const scratch = join(dir, name);
    const lock = join(dir, 'index.lock');
    const owner = spawnSync('git', ['--version']).pid;
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: owner, name }));
    linkSync(join(scratch, 'owner'), lock);

    const child = spawn('git', ['hash-object', '--stdin'], { cwd: merger, detached: true });
    const exited = once(child, 'exit');
    try {
      const pid = child.pid!;
      writeFileSync(join(scratch, 'git-pid'), String(pid));
      recoverDrainReservation(dir, ref);
      expect(existsSync(lock)).toBe(true);

      // Keep the event loop synchronous until recovery so Node cannot reap Git yet.
      child.kill('SIGKILL');
      const deadline = Date.now() + 2000;
      while (!hasExited(pid) && Date.now() < deadline) spawnSync('sleep', ['0.01']);
      expect(hasExited(pid)).toBe(true);
      expect(() => process.kill(-pid, 0)).not.toThrow();
      recoverDrainReservation(dir, ref);
      expect(existsSync(lock)).toBe(false);
    } finally {
      if (!child.killed) child.kill('SIGKILL');
      await exited;
    }
  });

  it.skipIf(process.platform === 'win32')('retries a crashed drain only after its vetoed merge has exited', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    const merger = initial.getState().mergerWorktreePath;
    await drain(initial);
    const sha = await fixture.commitFile(worker.name, 'pending.txt', 'pending work\n');
    const hook = installGitHook('pre-merge-commit', [
      'echo "$PPID" > "$0.pid"',
      'i=0; while [ ! -f "$0.release" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
      'exit 1',
    ].join('\n'));
    const program = `
      import { startMergeOrchestrator } from ${JSON.stringify(new URL('../merge-orchestrator.ts', import.meta.url).href)};
      const handle = await startMergeOrchestrator(${JSON.stringify(config)});
      await handle.registerWorker(${JSON.stringify(worker.name)}, ${JSON.stringify(base)});
      await handle.drainAndStop();
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    try {
      await vi.waitFor(() => expect(existsSync(hook + '.pid')).toBe(true), { timeout: 8000 });
      const pid = Number(readFileSync(hook + '.pid', 'utf8'));
      expect(readFileSync(join(merger, 'pending.txt'), 'utf8').trim()).toBe('pending work');
      child.kill('SIGKILL');
      await exited;
      git(config.repoRoot, 'config', '--unset-all', 'core.hooksPath');
      const busy = await start();
      await busy.registerWorker(worker.name, base);
      expect(await drain(busy)).toEqual({ unmerged: [{ workerName: worker.name, reason: 'git-error' }] });
      expect(ancestryStatus(sha)).toBe(1);

      writeFileSync(hook + '.release', '');
      await vi.waitFor(() => expect(hasExited(pid)).toBe(true), { timeout: 3000 });
      expect(ancestryStatus(sha)).toBe(1);
      const retry = await start();
      expect(git(merger, 'ls-files', '--', 'pending.txt')).toBe('pending.txt');
      await retry.registerWorker(worker.name, base);
      expect(existsSync(join(git(merger, 'rev-parse', '--absolute-git-dir'), 'index.lock'))).toBe(false);
      expect(await drain(retry)).toEqual({ unmerged: [] });
      expect(ancestryStatus(sha)).toBe(0);
      expect(git(merger, 'diff', '--cached', '--name-only', 'HEAD')).toBe('');
    } finally {
      writeFileSync(hook + '.release', '');
      if (!child.killed) child.kill('SIGKILL');
      await exited;
    }
  });

  it.each(['reset', 'ORIG_HEAD', 'leader ref', 'fetch', 'merge', 'merge checkout'])(
    'bounds Git %s by the remaining drain budget and preserves the worker for restart',
    async (step) => {
      const { repoRoot, leaderBranch } = config;
      const worker = fixture.workers[0];
      const base = fixture.getBranchSha(leaderBranch);
      // Allow for Git for Windows startup while keeping the same delay-to-budget ratio.
      const budget = process.platform === 'win32' ? 5000 : 1000;
      config.drainTimeoutMs = budget;
      const handle = await start();
      await handle.registerWorker(worker.name);
      await handle.registerWorker('worker-2');
      const checkout = step === 'merge checkout';
      if (checkout) await fixture.commitFile(worker.name, 'a-first.txt', 'first\n');
      const sha = await fixture.commitFile(worker.name, checkout ? 'z-slow.bin' : 'pending.txt', 'pending work\n');
      const queued = await fixture.commitFile('worker-2', 'queued.txt', 'queued work\n');
      const merger = handle.getState().mergerWorktreePath;
      const leaderRef = 'refs/heads/' + leaderBranch;
      const leaderLock = git(repoRoot, 'rev-parse', '--path-format=absolute', '--git-path', leaderRef + '.lock');
      const pidFile = join(repoRoot, 'slow-git.pids');
      vi.stubEnv('OMC_TEST_PID_FILE', pidFile.replaceAll('\\', '/'));
      const slow = [
        'trap "" TERM',
        'echo "$PPID $$" > "$OMC_TEST_PID_FILE"',
        `sleep ${budget * 1.5 / 1000}`,
        'touch "$OMC_TEST_PID_FILE.finished"',
      ].join('\n');
      // Stop only this fixture's Git so TERM cannot release locks before force-kill.
      const forceKill = [
        ...(process.platform === 'linux' ? [
          '[ "$(cat /proc/$PPID/comm)" = git ] && [ /proc/$PPID/cwd -ef . ] || exit 1',
          'trap \'[ /proc/$PPID/cwd -ef . ] && kill -CONT "$PPID"\' EXIT',
          'kill -STOP "$PPID" || exit 1',
        ] : []),
        slow,
      ].join('\n');
      if (step === 'ORIG_HEAD' || step === 'leader ref') {
        const ref = step === 'ORIG_HEAD' ? step : leaderRef;
        installGitHook('reference-transaction', [
          `[ "$1" = prepared ] && grep -q ' ${ref}$' || exit 0`,
          forceKill,
        ].join('\n'));
      } else if (step === 'reset' || checkout) {
        // Only signal that checkout is blocked after Git has written the first new file.
        writeFileSync(pidFile + '.filter', [
          '#!/bin/sh', 'cat',
          checkout ? 'grep -q "^first" a-first.txt || exit 1' : '',
          forceKill,
        ].join('\n'), { mode: 0o755 });
        git(repoRoot, 'config', 'filter.slow.smudge', 'exec "$OMC_TEST_PID_FILE.filter"');
        writeFileSync(join(merger, '.gitattributes'), (checkout ? 'z-slow.bin' : 'README.md') + ' filter=slow\n');
        if (checkout) writeFileSync(join(merger, 'notes.txt'), 'untracked notes\n');
        else rmSync(join(merger, 'README.md'));
      } else {
        writeFileSync(pidFile + '.upload', [
          '#!/bin/sh',
          step === 'fetch' ? slow : 'sleep 0.6',
          'exec git-upload-pack "$@"',
          '',
        ].join('\n'), { mode: 0o755 });
        git(repoRoot, 'remote', 'add', 'origin', repoRoot);
        git(repoRoot, 'config', 'remote.origin.uploadpack', 'exec "$OMC_TEST_PID_FILE.upload"');
        if (step === 'merge') {
          installGitHook('pre-merge-commit', [
            'exec >/dev/null 2>&1',
            slow,
            `git update-ref refs/heads/${leaderBranch} ${sha} ${base}`,
          ].join('\n'));
        }
      }

      const startTime = Date.now();
      const pending = drain(handle);
      if (step === 'ORIG_HEAD') {
        // A separate writer acquires the shared lock while Git holds only ORIG_HEAD.
        await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: budget });
        writeFileSync(leaderLock, base + '\n', { flag: 'wx' });
      }
      const result = await pending;
      const elapsed = Date.now() - startTime;
      if (step === 'ORIG_HEAD') {
        expect(readFileSync(leaderLock, 'utf-8')).toBe(base + '\n');
        rmSync(leaderLock);
      } else if (step === 'leader ref') {
        expect(existsSync(leaderLock)).toBe(false);
      }
      expect(result.unmerged).toEqual([
        { workerName: worker.name, reason: 'drain-timeout' },
        { workerName: 'worker-2', reason: 'drain-timeout' },
      ]);
      expect(elapsed).toBeGreaterThanOrEqual(budget - 50);
      expect(elapsed).toBeLessThan(budget * 1.4);
      const snapshot = () => [
        fixture.getBranchSha(leaderBranch),
        git(repoRoot, 'ls-files', '--stage'),
        git(merger, 'ls-files', '--stage'),
      ];
      const atReturn = snapshot();
      expect(atReturn[0]).toBe(base);
      const pids = readFileSync(pidFile, 'utf-8').trim().split(' ').map(Number);
      if (process.platform !== 'win32') {
        for (const pid of pids) {
          await vi.waitFor(() => expect(hasExited(pid)).toBe(true), { timeout: 500 });
        }
      }
      // Wait past the hook's natural finish to catch late writes from surviving descendants.
      await new Promise(resolve => setTimeout(resolve, budget * 1.5 + 50));
      expect(snapshot()).toEqual(atReturn);
      expect(existsSync(pidFile + '.finished')).toBe(false);
      expect(fixture.getBranchSha(worker.branch)).toBe(sha);
      expect(git(worker.worktreePath, 'rev-parse', 'HEAD')).toBe(sha);
      expect(ancestryStatus(sha)).toBe(1);
      expect(ancestryStatus(queued)).toBe(1);
      expect(events().some(event => event.type === 'merge_conflict')).toBe(false);
      if (checkout) {
        expect(existsSync(join(merger, 'a-first.txt'))).toBe(false);
        const saved = readdirSync(dirname(merger)).filter(name => name.startsWith('merger-interrupted-'));
        expect(saved).toHaveLength(1);
        expect(readFileSync(join(dirname(merger), saved[0], 'a-first.txt'), 'utf-8').trim()).toBe('first');
        expect(readFileSync(join(merger, 'notes.txt'), 'utf-8')).toBe('untracked notes\n');
      }
      if (step === 'reset' || checkout) git(repoRoot, 'config', '--unset-all', 'filter.slow.smudge');
      if (step === 'fetch' || step === 'merge') git(repoRoot, 'remote', 'remove', 'origin');
      if (step === 'merge' || step === 'ORIG_HEAD' || step === 'leader ref') git(repoRoot, 'config', '--unset-all', 'core.hooksPath');
      const gitDir = git(merger, 'rev-parse', '--absolute-git-dir');
      expect(existsSync(join(gitDir, 'index.lock'))).toBe(false);
      expect(existsSync(join(gitDir, 'ORIG_HEAD.lock'))).toBe(false);
      // A persisted observation alone cannot establish the worker's base after restart.
      config.drainTimeoutMs = 10_000;
      const recovered = await start();
      await recovered.registerWorker(worker.name);
      expect(await drain(recovered)).toEqual({
        unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
      });
      expect(fixture.getBranchSha(worker.branch)).toBe(sha);
      const restarted = await start();
      await restarted.registerWorker(worker.name, base);
      expect(await drain(restarted)).toEqual({ unmerged: [] });
      expect(ancestryStatus(sha)).toBe(0);
      if (checkout) {
        expect(git(repoRoot, 'show', leaderRef + ':a-first.txt')).toBe('first');
        expect(git(repoRoot, 'show', leaderRef + ':z-slow.bin')).toBe('pending work');
        expect(readFileSync(join(merger, 'notes.txt'), 'utf-8')).toBe('untracked notes\n');
      }
      expect(git(merger, 'diff', '--cached', '--name-only', 'HEAD')).toBe('');
    },
  );

  it.each(['fetch', 'merge'])('reports a failed Git %s separately from conflicts and timeouts', async (step) => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'pending.txt', 'pending work\n');
    const merger = handle.getState().mergerWorktreePath;
    if (step === 'fetch') {
      git(config.repoRoot, 'remote', 'add', 'origin', join(config.repoRoot, 'missing'));
    } else {
      const dir = git(merger, 'rev-parse', '--absolute-git-dir');
      git(merger, 'config', 'extensions.worktreeConfig', 'true');
      git(merger, 'config', '--worktree', 'include.path', 'policy.conf');
      git(merger, 'config', '--file', join(dir, 'policy.conf'), 'team.mergePolicy', 'veto');
      git(merger, 'config', '--worktree', `includeIf.gitdir:${dir}.path`, 'hooks.conf');
      installGitHook('pre-merge-commit', 'git config team.mergePolicy > merge-policy; exit 2', join(dir, 'hooks.conf'));
    }
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: 'worker-1', reason: 'git-error' }],
    });
    if (step === 'merge') expect(readFileSync(join(merger, 'merge-policy'), 'utf8').trim()).toBe('veto');
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'git_error', reason: expect.stringContaining('git ' + step + ' exited'),
    }));
    expect(events().some(event => event.type === 'merge_conflict')).toBe(false);
  });

  it('aborts a real index conflict introduced after a clean preview', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'AGENTS.md', 'worker version\n');
    commit(config.repoRoot, 'AGENTS.md', 'leader version\n');
    // The preview uses the harness merge driver. Make it fail only at the actual merge.
    installGitHook('post-checkout', 'git config merge.ours.driver false');
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: 'worker-1', reason: 'merge-conflict' }],
    });
    const merger = handle.getState().mergerWorktreePath;
    expect(git(merger, 'config', 'merge.ours.driver')).toBe('false');
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'merge_conflict', data: expect.objectContaining({ conflictingFiles: ['AGENTS.md'] }),
    }));
    expect(git(merger, 'ls-files', '--unmerged')).toBe('');
    expect(existsSync(join(git(merger, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'))).toBe(false);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it('drains a new commit on a registered worker without waiting for a poll', async () => {
    if (process.platform !== 'win32') git(config.repoRoot, 'config', 'core.preferSymlinkRefs', 'true');
    const handle = await start();
    if (process.platform !== 'win32') {
      const dir = git(handle.getState().mergerWorktreePath, 'rev-parse', '--absolute-git-dir');
      expect(readlinkSync(join(dir, 'HEAD'))).toBe('refs/heads/' + config.leaderBranch);
    }
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');

    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.each(['both branches', 'worker only', 'leader only'])(
    'checks work made before registration when the fresh base is in %s',
    async (baseIn) => {
      const { repoRoot, teamName, leaderBranch } = config;
      const reset = fixture.getBranchSha(leaderBranch);
      const base = commit(repoRoot, 'leader-start.txt', 'leader work at worktree creation\n');
      const worker = createWorkerWorktree(teamName, 'worker-fresh', repoRoot, leaderBranch);
      expect(worker).toMatchObject({ created: true, baseCommit: base });
      if (baseIn === 'leader only') git(worker.path, 'reset', '--hard', reset);
      const sha = commit(worker.path, 'early-work.txt', 'worker work while the team starts\n');
      if (baseIn === 'worker only') git(repoRoot, 'reset', '--hard', reset);
      const leaderBeforePoll = fixture.getBranchSha(leaderBranch);

      const handle = await start();
      await handle.registerWorker(worker.workerName, worker.baseCommit);
      expect(ancestryStatus(sha)).toBe(1);
      await handle.pollOnce();

      if (baseIn === 'both branches') {
        expect(ancestryStatus(sha)).toBe(0);
        expect(await drain(handle)).toEqual({ unmerged: [] });
      } else {
        expect(await drain(handle)).toEqual({
          unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
        });
        expect(fixture.getBranchSha(leaderBranch)).toBe(leaderBeforePoll);
        expect(fixture.getBranchSha(worker.branch)).toBe(sha);
        expect(ancestryStatus(sha)).toBe(1);
      }
    },
  );

  it.each(['missing', 'stale', 'inherited'])(
    'reports a clean tip first seen at registration with %s state and keeps it on the worker',
    async (state) => {
      const base = fixture.getBranchSha(config.leaderBranch);
      const worker = fixture.workers[0];
      const sha = await fixture.commitFile(worker.name, 'worker.txt', 'unverified work\n');
      if (state === 'stale') atomicWriteJson(persistedPath, { lastShas: { [worker.name]: base } });
      if (state === 'inherited') {
        atomicWriteJson(persistedPath, {
          lastShas: { [worker.name]: sha },
          inheritedShas: { [worker.name]: sha },
        });
      }

      const handle = await start();
      await handle.registerWorker(worker.name);
      await handle.pollOnce();
      expect(await drain(handle)).toEqual({
        unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
      });
      expect(savedState().lastShas[worker.name]).toBe(sha);
      expect(fixture.getBranchSha(worker.branch)).toBe(sha);
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
      expect(ancestryStatus(sha)).toBe(1);
      expect(events().filter((event) => event.type === 'merge_attempted')).toEqual([]);
    },
  );

  it('resumes automatic merges on a legacy worktree after the tip is manually integrated', async () => {
    const [worker, other] = fixture.workers;
    const unknown = await fixture.commitFile(worker.name, 'legacy.txt', 'legacy work\n');
    const handle = await start();
    await handle.registerWorker(worker.name);
    await handle.registerWorker(other.name);
    const next = await fixture.commitFile(worker.name, 'next.txt', 'still based on unknown work\n');
    const otherSha = await fixture.commitFile(other.name, 'other.txt', 'known worker work\n');
    await handle.pollOnce();
    expect(ancestryStatus(unknown)).toBe(1);
    expect(ancestryStatus(next)).toBe(1);
    expect(ancestryStatus(otherSha)).toBe(0);
    expect(fixture.getBranchSha(worker.branch)).toBe(next);
    expect(events()).not.toContainEqual(expect.objectContaining({
      type: 'rebase_triggered', worker: worker.name,
    }));

    await handle.unregisterWorker(worker.name);
    await handle.registerWorker(worker.name);
    // Observe the integration without a change to the worker ref.
    git(config.repoRoot, 'reset', '--hard', config.leaderBranch);
    git(config.repoRoot, 'merge', '--no-edit', worker.branch);
    await handle.pollOnce();
    const verified = await fixture.commitFile(worker.name, 'verified.txt', 'new worker work\n');
    await handle.pollOnce();
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(verified)).toBe(0);
  });

  it('does not restore a previously accepted worker commit after a leader reset and restart', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    await initial.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'previously accepted work\n');
    await initial.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(savedState().lastShas[worker.name]).toBe(sha);

    git(config.repoRoot, 'reset', '--hard', reset);
    const restarted = await start();
    await restarted.registerWorker(worker.name);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(events().filter((event) => event.type === 'merge_succeeded')).toHaveLength(1);
  });

  it.each(['poll', 'drain', 'restart'])(
    'preserves worker work and a discarded leader prefix when reconciled by %s',
    async (route) => {
      const { repoRoot, leaderBranch, teamName } = config;
      const reset = fixture.getBranchSha(leaderBranch);
      const discarded = commit(repoRoot, 'discarded.txt', 'old leader work\n');
      const worker = createWorkerWorktree(teamName, 'worker-reset', repoRoot, leaderBranch);
      let handle = await start();
      await handle.registerWorker(worker.workerName);
      const sha = commit(worker.path, 'README.md', '# worker work\n');

      if (route === 'restart') {
        commit(repoRoot, 'README.md', '# competing leader work\n');
        expect(await drain(handle)).toEqual({
          unmerged: [{ workerName: worker.workerName, reason: 'merge-conflict' }],
        });
        expect(savedState().lastShas[worker.workerName]).toBe(sha);
      }
      git(repoRoot, 'reset', '--hard', reset);
      if (route === 'restart') {
        handle = await start();
        await handle.registerWorker(worker.workerName);
      }
      if (route === 'poll') await handle.pollOnce();

      expect(await drain(handle)).toEqual({
        unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
      });
      expect(fixture.getBranchSha(leaderBranch)).toBe(reset);
      expect(fixture.getBranchSha(worker.branch)).toBe(sha);
      expect(ancestryStatus(discarded)).toBe(1);
      expect(ancestryStatus(sha)).toBe(1);
    },
  );

  it('does not infer an inherited base after an actual Git prune', async () => {
    const { repoRoot, leaderBranch, teamName } = config;
    const reset = fixture.getBranchSha(leaderBranch);
    const discarded = commit(repoRoot, 'discarded.txt', 'old leader work\n');
    const creation = commit(repoRoot, 'later.txt', 'later leader work\n');
    const worker = createWorkerWorktree(teamName, 'worker-rewound', repoRoot, leaderBranch);
    expect(worker.baseCommit).toBe(creation);
    const initial = await start();
    await initial.registerWorker(worker.workerName);
    git(worker.path, 'reset', '--hard', discarded);
    await initial.pollOnce();
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(savedState().lastShas[worker.workerName]).toBe(discarded);

    git(repoRoot, 'reset', '--hard', reset);
    git(repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    git(repoRoot, 'gc', '--prune=now');
    expect(spawnSync('git', ['cat-file', '-e', creation], { cwd: repoRoot, stdio: 'pipe' }).status)
      .toBeGreaterThan(0);
    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(discarded);
    expect(ancestryStatus(discarded)).toBe(1);
  });

  async function pauseFanout(backend: string) {
    const worker = fixture.workers[1];
    const { repoRoot, leaderBranch } = config;
    git(repoRoot, 'config', 'rebase.backend', backend);
    const handle = await start();
    await handle.registerWorker('worker-1');
    await handle.registerWorker(worker.name);

    const discarded = commit(repoRoot, 'discarded.txt', 'discarded leader work\n');
    const reset = await fixture.commitFile('worker-1', 'README.md', '# retained edit\n');
    const workerSha = await fixture.commitFile(worker.name, 'README.md', '# competing worker edit\n');
    await handle.pollOnce();
    const onto = fixture.getBranchSha(leaderBranch);
    expect(ancestryStatus(reset)).toBe(0);
    expect(ancestryStatus(discarded)).toBe(0);
    expect(git(worker.worktreePath, 'status', '--porcelain')).toMatch(/^UU README\.md$/m);
    const ontoPath = git(worker.worktreePath, 'rev-parse', '--git-path', 'rebase-' + backend + '/onto');
    expect(readFileSync(ontoPath, 'utf-8').trim()).toBe(onto);
    expect(existsSync(join(worker.worktreePath, '.hook-paused'))).toBe(true);
    return { handle, worker, reset, discarded, workerSha, onto };
  }

  it.each(['apply', 'merge'])('reports work in a recovered %s rebase even after the conflict disappears on leader',
    async (backend) => {
      const root = fixture.getBranchSha(config.leaderBranch);
      config = { ...config, serviceGeneration: 1, serviceAttemptId: 'before-restart' };
      const { handle, worker, onto, workerSha } = await pauseFanout(backend);
      await drain(handle);
      config = { ...config, serviceGeneration: 2, serviceAttemptId: 'after-restart' };
      const restarted = await start();
      if (backend === 'apply') rmSync(join(worker.worktreePath, '.hook-paused'));
      expect((await recoverFromRestart(config)).orphanedRebases).toContain(worker.name);
      git(config.repoRoot, 'reset', '--hard', root);

      await restarted.registerWorker(worker.name);
      await restarted.pollOnce();
      expect(await drain(restarted)).toEqual({
        unmerged: [{ workerName: worker.name, reason: 'rebase-in-progress' }],
      });
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(root);
      expect(fixture.getBranchSha(worker.branch)).toBe(workerSha);
      expect(ancestryStatus(workerSha)).toBe(1);
      expect(ancestryStatus(onto)).toBe(1);
      expect(git(worker.worktreePath, 'status', '--porcelain')).toMatch(/^UU README\.md$/m);
    },
  );

  it.each(['drain', 'poll'])('keeps a leader reset after skipping an apply rebase and running %s first',
    async (first) => {
      const { handle, worker, reset, discarded, onto } = await pauseFanout('apply');
      git(config.repoRoot, 'reset', '--hard', reset);
      git(worker.worktreePath, 'rebase', '--skip');
      expect(fixture.getBranchSha(worker.branch)).toBe(onto);
      if (first === 'poll') await handle.pollOnce();
      expect(await drain(handle)).toEqual({ unmerged: [] });

      expect(existsSync(join(worker.worktreePath, '.hook-paused'))).toBe(false);
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
      expect(fixture.getBranchSha(worker.branch)).toBe(onto);
      expect(ancestryStatus(discarded)).toBe(1);
    },
  );

  it('merges work resolved on the verified fan-out target in the same service', async () => {
    const { handle, worker, onto } = await pauseFanout('apply');
    writeFileSync(join(worker.worktreePath, 'README.md'), '# resolved worker work\n');
    git(worker.worktreePath, 'add', '--', 'README.md');
    git(worker.worktreePath, '-c', 'core.editor=true', 'rebase', '--continue');
    const resolved = fixture.getBranchSha(worker.branch);
    expect(git(worker.worktreePath, 'rev-parse', 'HEAD^')).toBe(onto);
    expect(ancestryStatus(resolved)).toBe(1);

    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(resolved)).toBe(0);
  });

  it('merges the worker tip rewritten by a clean fan-out rebase', async () => {
    const [first, second] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(first.name);
    await handle.registerWorker(second.name);
    const merged = await fixture.commitFile(first.name, 'first.txt', 'first worker work\n');
    const beforeRebase = await fixture.commitFile(second.name, 'second.txt', 'second worker work\n');

    await handle.pollOnce();
    const rebased = fixture.getBranchSha(second.branch);
    expect(rebased).not.toBe(beforeRebase);
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(merged)).toBe(0);
    expect(ancestryStatus(rebased)).toBe(0);
    expect(ancestryStatus(beforeRebase)).toBe(1);
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'merge_succeeded', worker: second.name, data: expect.objectContaining({ targetSha: rebased }),
    }));
  });

  it('merges new work when GC prunes the superseded fan-out base', async () => {
    const [first, second] = fixture.workers;
    const { repoRoot, leaderBranch } = config;
    const reset = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(first.name);
    await handle.registerWorker(second.name);
    commit(repoRoot, 'discarded.txt', 'old leader work\n');
    await fixture.commitFile(first.name, 'first.txt', 'initial worker work\n');
    await handle.pollOnce();
    const inherited = fixture.getBranchSha(leaderBranch);
    expect(fixture.getBranchSha(second.branch)).toBe(inherited);
    await handle.unregisterWorker(first.name);

    git(repoRoot, 'reset', '--hard', reset);
    git(second.worktreePath, 'reset', '--hard', reset);
    await handle.pollOnce();
    expect(savedState().lastShas[second.name]).toBe(reset);
    git(repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    git(repoRoot, 'gc', '--prune=now');
    expect(spawnSync('git', ['cat-file', '-e', inherited], { cwd: repoRoot, stdio: 'pipe' }).status)
      .toBeGreaterThan(0);

    const sha = await fixture.commitFile(second.name, 'second.txt', 'work above the confirmed reset\n');
    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n'))
      .toEqual(['README.md', 'second.txt']);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('preserves the leader reset when the fan-out observation could not be saved', async () => {
    const receiver = fixture.workers[1];
    const handle = await start();
    await handle.registerWorker('worker-1');
    await handle.registerWorker(receiver.name);
    rmSync(persistedPath);
    mkdirSync(persistedPath);

    const discarded = commit(config.repoRoot, 'discarded.txt', 'discarded leader work\n');
    const reset = await fixture.commitFile('worker-1', 'worker.txt', 'retained worker work\n');
    await handle.pollOnce();
    const inherited = fixture.getBranchSha(config.leaderBranch);
    expect(fixture.getBranchSha(receiver.branch)).toBe(inherited);
    expect(ancestryStatus(discarded)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
    rmSync(persistedPath, { recursive: true });
    git(config.repoRoot, 'reset', '--hard', reset);

    const restarted = await start();
    await restarted.registerWorker(receiver.name);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: receiver.name, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(receiver.branch)).toBe(inherited);
    expect(ancestryStatus(discarded)).toBe(1);
  });

  it('reports a missing worker ref even when the saved observation is in the leader', async () => {
    const { repoRoot, teamName, leaderBranch } = config;
    const worker = createWorkerWorktree(teamName, 'worker-detached', repoRoot, leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    atomicWriteJson(persistedPath, { lastShas: { [worker.workerName]: base } });
    git(worker.path, 'checkout', '--detach');
    git(repoRoot, 'branch', '-D', worker.branch);

    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    expect(await drain(restarted)).toEqual({
      unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
  });

  it('merges the checked SHA even when the worker ref moves at checkout', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const observed = await fixture.commitFile(worker.name, 'observed.txt', 'observed worker work\n');

    git(worker.worktreePath, 'checkout', '--detach', base);
    const replacement = commit(worker.worktreePath, 'replacement.txt', 'moved worker ref\n');
    git(worker.worktreePath, 'checkout', worker.branch);
    const branchRef = 'refs/heads/' + worker.branch;
    installGitHook('post-checkout', ['git update-ref', branchRef, replacement, observed].join(' '));

    await handle.pollOnce();
    expect(fixture.getBranchSha(worker.branch)).toBe(replacement);
    expect(ancestryStatus(observed)).toBe(0);
    expect(ancestryStatus(replacement)).toBe(1);
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'merge_succeeded', data: expect.objectContaining({ targetSha: observed }),
    }));

    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
    });
    expect(ancestryStatus(replacement)).toBe(1);
  });

  it('keeps a leader reset that happens during the merger checkout', async () => {
    const { repoRoot, teamName, leaderBranch } = config;
    const reset = fixture.getBranchSha(leaderBranch);
    const base = commit(repoRoot, 'discarded.txt', 'old leader work\n');
    const worker = createWorkerWorktree(teamName, 'worker-checkout-reset', repoRoot, leaderBranch);
    expect(worker.baseCommit).toBe(base);
    const handle = await start();
    await handle.registerWorker(worker.workerName);
    const sha = commit(worker.path, 'worker.txt', 'worker work\n');
    installGitHook('post-checkout', 'git reset --hard ' + reset);

    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
    });
    expect(fixture.getBranchSha(leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(base)).toBe(1);
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.each([
    { phase: 'pause marker', reason: 'worker-base-unknown' },
    { phase: 'apply rebase', reason: 'rebase-in-progress' },
  ])('holds worker work when a $phase starts during the merger checkout', async ({ phase, reason }) => {
    const [worker, other] = fixture.workers;
    const leader = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'README.md', '# pending worker edit\n');
    vi.stubEnv('OMC_TEST_CHECKOUT_WORKER_PATH', worker.worktreePath);

    if (phase === 'pause marker') {
      installGitHook('post-checkout', ': > "$OMC_TEST_CHECKOUT_WORKER_PATH/.hook-paused"');
    } else {
      const onto = await fixture.commitFile(other.name, 'README.md', '# conflicting rebase target\n');
      installGitHook('post-checkout', [
        'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
        'git -c core.hooksPath="$0.no-hooks" -C "$OMC_TEST_CHECKOUT_WORKER_PATH" rebase --apply ' + onto,
      ].join('\n'));
    }

    const result = await drain(handle);
    if (phase === 'pause marker') {
      expect(existsSync(join(worker.worktreePath, '.hook-paused'))).toBe(true);
    } else {
      expect(git(worker.worktreePath, 'status', '--porcelain')).toMatch(/^UU README\.md$/m);
    }
    expect(result).toEqual({ unmerged: [{ workerName: worker.name, reason }] });
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(leader);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('keeps a merge reversed by a post-merge hook pending through poll and drain', async () => {
    const worker = fixture.workers[0];
    const reset = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'discarded.txt', 'worker work withdrawn from the leader\n');
    const hook = installGitHook('post-merge', [
      'if test ! -f "$0.merged"; then',
      '  git rev-parse HEAD > "$0.merged"',
      '  git reset --hard ' + reset,
      'fi',
    ].join('\n'));

    await handle.pollOnce();
    expect(ancestryStatus(sha, readFileSync(hook + '.merged', 'utf-8').trim())).toBe(0);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);

    await handle.pollOnce();
    const result = await drain(handle);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(reset);
    expect(fixture.getBranchSha(worker.branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(result).toEqual({ unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }] });
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });
});
