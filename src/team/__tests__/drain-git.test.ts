import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHook } from 'node:async_hooks';
import childProcess, { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture, hasExited } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { DrainTimeout, recoverDrainReservation } from '../drain-git.js';

describe('Team drain Git operations', () => {
  const { setup, cleanup, start, drain, ancestryStatus, events, git, commit, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  function installLeaderCheckoutStop(prefix: string, extra: string[] = []) {
    const filter = join(fixture.repoRoot, '..', `${prefix}-filter`);
    const pidFile = join(fixture.repoRoot, '..', `${prefix}.pids`);
    writeFileSync(filter, [
      '#!/bin/sh',
      'cat',
      'if [ "$PWD" -ef "$OMC_TEST_LEADER" ]; then',
      ...extra,
      '  kill -STOP "$PPID" || exit 1',
      '  trap "" TERM',
      '  touch "$OMC_TEST_PID_FILE.started"',
      '  sleep 5',
      '  touch "$OMC_TEST_PID_FILE.finished"',
      'fi',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('OMC_TEST_LEADER', fixture.repoRoot);
    vi.stubEnv('OMC_TEST_FILTER', filter);
    vi.stubEnv('OMC_TEST_PID_FILE', pidFile);
    git(fixture.repoRoot, 'config', 'filter.slow.smudge', 'exec "$OMC_TEST_FILTER"');
    return { pidFile };
  }

  it.each(['poll', 'drain', 'restart'])('uses the current leader merge attributes during %s even with driver diagnostics', async (mode) => {
    const { repoRoot, leaderBranch } = config;
    if (process.platform === 'win32') config.drainTimeoutMs = 30_000;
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
    // The smudge filter belongs to the merger checkout under test; the leader
    // worktree still takes the merged files when advanceLeader fast-forwards it.
    git(merger, 'config', 'extensions.worktreeConfig', 'true');
    git(merger, 'config', '--worktree', 'filter.excluded.smudge', 'touch smudge-called; exit 1');
    git(merger, 'config', '--worktree', 'filter.excluded.required', 'true');

    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(existsSync(join(merger, 'smudge-called'))).toBe(false);
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(merger, 'show', 'HEAD:skip/new.bin')).toBe('excluded');
    expect(git(merger, 'ls-files', '-t', '--', 'skip/new.bin')).toBe('S skip/new.bin');
    expect(existsSync(join(merger, 'skip', 'new.bin'))).toBe(false);
    expect(readFileSync(join(merger, 'keep', 'in.txt'), 'utf-8').trim()).toBe('included');
  });

  it('hands off a poll after reset without updating remote-tracking refs during drain', async () => {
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
    const hook = installGitHook('reference-transaction', 'grep -q " ORIG_HEAD$" && touch "$0.ready"');
    let stopping: ReturnType<typeof drain> | undefined;
    const handoff = createHook({
      after() {
        if (!existsSync(hook + '.ready')) return;
        handoff.disable();
        // The marker only synchronizes reset. Don't spawn Git Bash for every
        // subsequent ref transaction inside the Windows drain budget.
        rmSync(hook);
        stopping = drain(handle);
      },
    });
    handoff.enable();
    try {
      await handle.pollOnce();
    } finally {
      handoff.disable();
    }
    expect(await stopping).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    expect(() => git(repoRoot, 'cat-file', '-e', remoteSha)).toThrow();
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

    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: 'worker-1', reason: 'leader-blocked' }] });
    expect(existsSync(checkout + '.called')).toBe(true);
    expect(existsSync(hook + '.veto')).toBe(true);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it('honors a pre-merge veto selected by checkout during drain', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'pending.txt', 'pending work\n');
    const original = dirname(installGitHook('reference-transaction', 'cat >/dev/null'));
    const next = join(original, 'next');
    mkdirSync(next);
    writeFileSync(join(original, 'post-checkout'), [
      '#!/bin/sh',
      'git config core.hooksPath "$(git rev-parse --git-path hooks/next)"',
    ].join('\n'), { mode: 0o755 });
    const veto = join(next, 'pre-merge-commit');
    writeFileSync(veto, '#!/bin/sh\ntouch "$0.called"\nexit 1\n', { mode: 0o755 });

    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: 'worker-1', reason: 'git-error' }] });
    expect(existsSync(veto + '.called')).toBe(true);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it('resumes partial ref pin recovery after exhausting the new drain budget', async () => {
    const initial = await start();
    const merger = initial.getState().mergerWorktreePath;
    await drain(initial);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const name = 'omc-drain-ABC123';
    const scratch = join(dir, name);
    const pins = join(scratch, 'refs', 'worktree');
    const locks = join(dir, 'refs', 'worktree');
    mkdirSync(pins, { recursive: true });
    mkdirSync(locks, { recursive: true });
    const pid = spawnSync('git', ['--version']).pid;
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid, name }));
    writeFileSync(join(scratch, 'git-pid'), String(pid));
    linkSync(join(scratch, 'owner'), join(dir, 'index.lock'));
    for (let i = 0; i < 50; i++) {
      writeFileSync(join(locks, `${i}.lock`), '');
      linkSync(join(locks, `${i}.lock`), join(pins, `${i}.lock`));
    }
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => 50 - readdirSync(pins).length);
    try {
      expect(() => recoverDrainReservation(dir, 'refs/heads/main', 10)).toThrow(DrainTimeout);
    } finally {
      clock.mockRestore();
    }
    expect(readdirSync(pins)).toHaveLength(40);
    expect(existsSync(join(dir, 'index.lock'))).toBe(true);
    expect(existsSync(join(scratch, 'git-pid'))).toBe(true);
    recoverDrainReservation(dir, 'refs/heads/main');
    expect(readdirSync(locks)).toHaveLength(0);
    expect(existsSync(join(dir, 'index.lock'))).toBe(false);
  });

  it('recovers interrupted checkout candidates on restart without moving tracked or unrelated files', async () => {
    const initial = await start();
    const merger = initial.getState().mergerWorktreePath;
    await drain(initial);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const base = fixture.getBranchSha(config.leaderBranch);
    const name = 'omc-drain-ABC123';
    const scratch = join(dir, name);
    const lock = join(dir, 'index.lock');
    const owner = spawnSync('git', ['--version']).pid;
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: owner, name }));
    writeFileSync(join(scratch, 'git-pid'), String(owner));
    writeFileSync(join(scratch, 'index'), readFileSync(join(dir, 'index')));
    writeFileSync(join(scratch, 'checkout.json'), JSON.stringify({
      base, candidates: ['pending.txt', 'README.md'],
    }));
    linkSync(join(scratch, 'owner'), lock);
    writeFileSync(join(merger, 'pending.txt'), 'interrupted checkout with concurrent edits\n');
    writeFileSync(join(merger, 'README.md'), '# tracked local edits\n');
    writeFileSync(join(merger, 'notes.txt'), 'unrelated untracked notes\n');

    const restarted = await start();
    expect(restarted.getState().mergerWorktreePath).toBe(merger);
    expect(existsSync(join(merger, 'pending.txt'))).toBe(false);
    const saved = readdirSync(dirname(merger)).filter(entry => entry.startsWith('merger-interrupted-'));
    expect(saved).toHaveLength(1);
    const recovered = join(dirname(merger), saved[0]);
    expect(readdirSync(recovered)).toEqual(['pending.txt']);
    expect(readFileSync(join(recovered, 'pending.txt'), 'utf8')).toBe('interrupted checkout with concurrent edits\n');
    expect(readFileSync(join(merger, 'README.md'), 'utf8')).toBe('# tracked local edits\n');
    expect(readFileSync(join(merger, 'notes.txt'), 'utf8')).toBe('unrelated untracked notes\n');
    expect(git(merger, 'diff', '--cached', '--name-only', base)).toBe('');
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
  });

  it.runIf(process.platform === 'win32').each([
    ['SetInformationJobObject', 'Cannot configure drain job'],
    ['AssignProcessToJobObject', 'Cannot join drain job'],
  ])('keeps work pending without launching Git when %s fails', async (operation, diagnostic) => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'pending.txt', 'pending work\n');
    const trace = join(config.repoRoot, 'git-trace.json').replaceAll('\\', '/');

    // Pass a null Job handle to one real Windows API, keeping the host's
    // failure checks and process protocol intact.
    const launch = childProcess.spawn;
    let stderr = '';
    const spy = vi.spyOn(childProcess, 'spawn').mockImplementationOnce((command, args, options) => {
      const file = args.at(-1)!;
      const script = readFileSync(file, 'utf8');
      writeFileSync(file, script.replace(`::${operation}($job,`, `::${operation}([IntPtr]::Zero,`));
      const host = launch(command, args, {
        ...options, env: { ...options.env, GIT_TRACE2_EVENT: trace },
      });
      host.stderr?.on('data', chunk => { stderr += chunk; });
      return host;
    });
    syncBuiltinESMExports();
    try {
      const result = await drain(handle);
      expect(result.unmerged.map(entry => entry.workerName)).toEqual([worker.name]);
      expect(stderr).toContain(diagnostic);
      expect(existsSync(trace)).toBe(false);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    const retry = await start();
    await retry.registerWorker(worker.name, base);
    vi.stubEnv('GIT_TRACE2_EVENT', trace);
    expect(await drain(retry)).toEqual({ unmerged: [] });
    expect(existsSync(trace)).toBe(true);
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.each([
    'reset', 'ORIG_HEAD', 'leader ref', 'nested ref', 'nested ref options', 'nested bookkeeping ref',
    'nested alias', 'nested absolute alias', 'nested worktree', 'nested replace', 'nested push', 'nested packed deletion', 'nested packed creation',
    'nested packed loose branch deletion', 'nested packed foreign lock', 'nested packed shell alias foreign lock', 'nested packed shell alias trace off',
    'nested pin prefix', 'merge', 'merge checkout', 'merge checkout empty directory',
    'merge checkout nested directories', 'merge checkout oversized names', 'merge checkout refresh',
    'merge checkout limited buffer',
  ])(
    'bounds Git %s by the remaining drain budget and preserves the worker for restart',
    async (step) => {
      const { repoRoot, leaderBranch } = config;
      const worker = fixture.workers[0];
      const base = fixture.getBranchSha(leaderBranch);
      const nested = step.startsWith('nested ');
      const posixBudget = step === 'merge' ? 4000 : 2000;
      // Windows Git, hook and Job startup can take several seconds before the
      // blocking hook/filter runs. Keep enough headroom for the marker to be
      // written before the drain deadline instead of timing out during setup.
      const budget = process.platform === 'win32' ? (nested || step.startsWith('merge') ? 15_000 : 10_000) : posixBudget;
      config.drainTimeoutMs = budget;
      // Keep checkout bytes independent of Git for Windows' default conversion.
      git(repoRoot, 'config', 'core.autocrlf', 'false');
      const handle = await start();
      await handle.registerWorker(worker.name);
      await handle.registerWorker('worker-2');
      const checkout = step.startsWith('merge checkout');
      const emptyDirectory = step === 'merge checkout empty directory';
      const oversized = step === 'merge checkout oversized names';
      const additionalNames = oversized
        ? Array.from({ length: 400 }, (_, index) => `b-${String(index).padStart(3, '0')}-${'x'.repeat(52)}.txt`)
        : [];
      if (oversized) {
        expect(Buffer.byteLength(additionalNames.join('\0'))).toBeGreaterThan(24_000);
        for (const name of additionalNames) writeFileSync(join(worker.worktreePath, name), `addition ${name}\n`);
        git(worker.worktreePath, 'add', '--all');
      }
      if (checkout) await fixture.commitFile(worker.name, 'a-first.txt', 'first\n');
      const sha = await fixture.commitFile(worker.name, checkout ? 'z-slow.bin' : 'pending.txt', 'pending work\n');
      const queued = await fixture.commitFile('worker-2', 'queued.txt', 'queued work\n');
      const merger = handle.getState().mergerWorktreePath;
      const leaderRef = 'refs/heads/' + leaderBranch;
      const leaderLock = git(repoRoot, 'rev-parse', '--path-format=absolute', '--git-path', leaderRef + '.lock');
      const replace = step === 'nested replace';
      const oldBlob = replace ? git(repoRoot, 'rev-parse', `${sha}:pending.txt`) : '';
      const newBlob = replace ? git(repoRoot, 'rev-parse', `${queued}:queued.txt`) : '';
      const bookkeeping = ['nested bookkeeping ref', 'nested alias', 'nested absolute alias', 'nested worktree'].includes(step) || step.startsWith('nested packed ');
      if (step === 'nested absolute alias') {
        const executable = git(repoRoot, '-c', 'alias.locate=!command -v git', 'locate');
        git(repoRoot, 'config', 'alias.record', `!"${executable}" update-ref`);
      }
      const looseBranch = step === 'nested packed loose branch deletion';
      const packedDeletion = step === 'nested packed deletion' || looseBranch;
      const shellAlias = step.startsWith('nested packed shell alias');
      if (step === 'nested packed shell alias trace off') vi.stubEnv('GIT_TRACE2', 'off');
      const foreign = step === 'nested packed foreign lock' || shellAlias;
      const packedCreation = step === 'nested packed creation' || foreign;
      const pinPrefix = step === 'nested pin prefix';
      const bookkeepingRef = foreign ? 'refs/tags/bookkeeping' : 'refs/heads/bookkeeping';
      const push = step === 'nested push';
      if (push) {
        const remote = join(repoRoot, '.git', 'remote.git');
        git(repoRoot, 'init', '--bare', remote);
        git(repoRoot, 'remote', 'add', 'origin', remote);
        git(repoRoot, 'push', 'origin', leaderBranch);
      }
      const nestedRef = push ? 'refs/remotes/origin/bookkeeping'
        : replace ? `refs/replace/${oldBlob}` : bookkeeping ? bookkeepingRef : pinPrefix ? 'refs/heads/x' : leaderRef;
      const nestedLock = git(repoRoot, 'rev-parse', '--path-format=absolute', '--git-path', nestedRef + '.lock');
      const packedRefs = git(repoRoot, 'rev-parse', '--path-format=absolute', '--git-path', 'packed-refs');
      const pinPrefixLock = git(repoRoot, 'rev-parse', '--path-format=absolute', '--git-path', 'refs/heads/x-pin/y.lock');
      if (packedCreation) {
        git(repoRoot, 'update-ref', bookkeepingRef, base);
        if (foreign) writeFileSync(nestedLock, 'other writer\n', { flag: 'wx' });
        expect(readFileSync(nestedLock.slice(0, -'.lock'.length), 'utf8').trim()).toBe(base);
        expect(existsSync(packedRefs)).toBe(false);
      }
      if (looseBranch) {
        git(repoRoot, 'pack-refs', '--all', '--prune');
        git(repoRoot, 'branch', 'bookkeeping', base);
        expect(readFileSync(packedRefs, 'utf8')).not.toContain(bookkeepingRef);
      } else if (packedDeletion) {
        git(repoRoot, 'update-ref', bookkeepingRef, base);
        git(repoRoot, 'pack-refs', '--all', '--prune');
        expect(readFileSync(packedRefs, 'utf8')).toContain(`${base} ${bookkeepingRef}`);
        expect(existsSync(nestedLock.slice(0, -'.lock'.length))).toBe(false);
      }
      const pidFile = join(repoRoot, 'slow-git.pids');
      vi.stubEnv('OMC_TEST_PID_FILE', pidFile.replaceAll('\\', '/'));
      const slow = [
        'trap "" TERM',
        'echo "$PPID $$" > "$OMC_TEST_PID_FILE"',
        `sleep ${budget * 1.1 / 1000}`,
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
      if (step === 'ORIG_HEAD' || step === 'leader ref' || nested) {
        const ref = step === 'ORIG_HEAD' ? step : nestedRef;
        if (nested) {
          installGitHook('pre-merge-commit', [
            '[ "$(git rev-parse --git-path hooks/)" -ef "$(dirname "$0")" ] || exit 1',
            pinPrefix ? `NESTED_UPDATE=1 git update-ref refs/heads/x-pin/y ${sha} || exit 1` : '',
            push ? `NESTED_UPDATE=1 git push origin HEAD:${bookkeepingRef}`
              : step === 'nested worktree' ? `NESTED_UPDATE=1 git worktree add -b bookkeeping "$OMC_TEST_PID_FILE.tree" ${sha}`
              : step === 'nested absolute alias' ? `NESTED_UPDATE=1 git record ${nestedRef} ${sha}`
              : shellAlias ? "NESTED_UPDATE=1 git -c alias.pack='!git pack-refs --no-prune' pack"
              : foreign ? 'NESTED_UPDATE=1 git pack-refs --no-prune'
              : packedCreation ? 'NESTED_UPDATE=1 git -c alias.pack="pack-refs --all" pack'
              : looseBranch ? 'NESTED_UPDATE=1 git branch -D bookkeeping'
              : replace ? `NESTED_UPDATE=1 git replace ${oldBlob} ${newBlob}` : packedDeletion
              ? `NESTED_UPDATE=1 git update-ref -d ${nestedRef} ${base}`
              : `NESTED_UPDATE=1 git ${step === 'nested ref options' ? '-C . -c review.option=true ' : ''}${step === 'nested alias' ? '-c alias.record=update-ref record' : 'update-ref'} ${nestedRef} ${sha}${bookkeeping || pinPrefix ? '' : ` ${base}`}`,
          ].join('\n'));
        }
        installGitHook('reference-transaction', [
          nested ? '[ "$NESTED_UPDATE" = 1 ] || exit 0' : '',
          `[ "$1" = prepared ] && grep -q ' ${ref}$' || exit 0`,
          step === 'nested ref options' ? '[ "$(git config review.option)" = true ] || exit 1' : '',
          forceKill,
        ].join('\n'));
      } else if (step === 'reset' || checkout) {
        // Only signal that checkout is blocked after Git has written the first new file.
        writeFileSync(pidFile + '.filter', [
          '#!/bin/sh', 'cat',
          checkout ? 'grep -q "^first" a-first.txt || exit 1' : '',
          oversized ? `test -f '${additionalNames[additionalNames.length - 1]}' || exit 1` : '',
          forceKill,
        ].join('\n'), { mode: 0o755 });
        git(repoRoot, 'config', 'filter.slow.smudge', 'exec "$OMC_TEST_PID_FILE.filter"');
        writeFileSync(join(merger, '.gitattributes'), (checkout ? 'z-slow.bin' : 'README.md') + ' filter=slow\n');
        if (checkout) writeFileSync(join(merger, 'notes.txt'), 'untracked notes\n');
        else rmSync(join(merger, 'README.md'));
        if (emptyDirectory) {
          mkdirSync(join(merger, 'a-first.txt'));
          expect(readdirSync(join(merger, 'a-first.txt'))).toEqual([]);
        }
        if (step === 'merge checkout nested directories') {
          mkdirSync(join(merger, 'a-first.txt', 'empty', 'child'), { recursive: true });
        }
        if (step === 'merge checkout refresh') installGitHook('post-checkout', 'touch -t 200001010000 README.md');
      } else {
        installGitHook('post-checkout', 'sleep 2');
        installGitHook('pre-merge-commit', [
          'exec >/dev/null 2>&1',
          slow,
          `git update-ref refs/heads/${leaderBranch} ${sha} ${base}`,
        ].join('\n'));
      }

      // Scale down the real Git stdout limit instead of committing 16 MiB of paths.
      const launch = childProcess.spawnSync;
      let queriedDiffIndex = false;
      const limit = step === 'merge checkout limited buffer' || oversized
        ? vi.spyOn(childProcess, 'spawnSync').mockImplementation((cmd, args, options) => {
          if (cmd === 'git' && args?.includes('diff-index')) queriedDiffIndex = true;
          return launch(cmd, args, step === 'merge checkout limited buffer' && options?.env?.GIT_INDEX_FILE
            ? { ...options, maxBuffer: 4 } : options);
        })
        : undefined;
      if (limit) syncBuiltinESMExports();
      const startTime = Date.now();
      const pending = drain(handle);
      if (step === 'ORIG_HEAD') {
        // A separate writer acquires the shared lock while Git holds only ORIG_HEAD.
        await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: budget });
        writeFileSync(leaderLock, base + '\n', { flag: 'wx' });
      }
      const result = await pending.finally(() => {
        if (limit) {
          limit.mockRestore();
          syncBuiltinESMExports();
        }
      });
      const elapsed = Date.now() - startTime;
      expect(existsSync(pidFile)).toBe(true);
      if (oversized) expect(queriedDiffIndex).toBe(true);
      if (foreign) {
        expect(readFileSync(nestedLock, 'utf8')).toBe('other writer\n');
        rmSync(nestedLock);
      }
      if (step === 'ORIG_HEAD') {
        expect(readFileSync(leaderLock, 'utf-8')).toBe(base + '\n');
        rmSync(leaderLock);
      } else if (step === 'leader ref' || nested) {
        expect(existsSync(leaderLock)).toBe(false);
        expect(existsSync(nestedLock)).toBe(false);
      }
      if (packedDeletion || packedCreation) {
        expect(existsSync(packedRefs + '.lock')).toBe(false);
        expect(existsSync(packedRefs + '.new')).toBe(false);
        expect(git(repoRoot, 'rev-parse', bookkeepingRef)).toBe(base);
      }
      if (packedCreation) expect(existsSync(packedRefs)).toBe(false);
      if (pinPrefix) {
        expect(fixture.getBranchSha('x-pin/y')).toBe(sha);
        expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/heads/x')).toBe('');
        expect(existsSync(pinPrefixLock)).toBe(false);
      }
      expect(result.unmerged).toEqual([
        { workerName: worker.name, reason: 'drain-timeout' },
        { workerName: 'worker-2', reason: 'drain-timeout' },
      ]);
      expect(elapsed).toBeGreaterThanOrEqual(budget - 50);
      expect(elapsed).toBeLessThan(budget + 1000);
      const snapshot = () => [
        fixture.getBranchSha(leaderBranch),
        git(repoRoot, 'ls-files', '--stage'),
        git(merger, 'ls-files', '--stage'),
      ];
      const atReturn = snapshot();
      expect(atReturn[0]).toBe(base);
      if (process.platform !== 'win32') {
        const pids = readFileSync(pidFile, 'utf-8').trim().split(' ').map(Number);
        for (const pid of pids) {
          await vi.waitFor(() => expect(hasExited(pid)).toBe(true), { timeout: 500 });
        }
      }
      const remainingSleep = budget * 1.1 - (Date.now() - statSync(pidFile).mtimeMs);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, remainingSleep) + (process.platform === 'win32' ? 1000 : 50)));
      expect(snapshot()).toEqual(atReturn);
      expect(existsSync(pidFile + '.finished')).toBe(false);
      expect(fixture.getBranchSha(worker.branch)).toBe(sha);
      expect(git(worker.worktreePath, 'rev-parse', 'HEAD')).toBe(sha);
      expect(ancestryStatus(sha)).toBe(1);
      expect(ancestryStatus(queued)).toBe(1);
      expect(events().some(event => event.type === 'merge_conflict')).toBe(false);
      const gitDir = git(merger, 'rev-parse', '--absolute-git-dir');
      const indexLock = join(gitDir, 'index.lock');
      const deferredCleanup = (() => {
        if (!existsSync(indexLock)) return false;
        try {
          const owner = JSON.parse(readFileSync(indexLock, 'utf8')) as { name?: unknown };
          if (typeof owner?.name !== 'string' || !/^omc-drain-[a-zA-Z0-9]{6}$/.test(owner.name)) return false;
          return existsSync(join(gitDir, owner.name, 'deferred'));
        } catch {
          return false;
        }
      })();
      if (checkout && !oversized && !deferredCleanup) {
        expect(existsSync(join(merger, 'a-first.txt'))).toBe(false);
        const saved = readdirSync(dirname(merger)).filter(name => name.startsWith('merger-interrupted-'));
        expect(saved).toHaveLength(1);
        expect(readFileSync(join(dirname(merger), saved[0], 'a-first.txt'), 'utf-8').trim()).toBe('first');
        expect(readFileSync(join(merger, 'README.md'), 'utf-8')).toBe('# test repo\n');
        expect(readFileSync(join(merger, 'notes.txt'), 'utf-8')).toBe('untracked notes\n');
      }
      if (step === 'reset' || checkout) git(repoRoot, 'config', '--unset-all', 'filter.slow.smudge');
      if (push) {
        installGitHook('reference-transaction', 'exit 0');
        git(repoRoot, 'fetch', 'origin');
        expect(git(repoRoot, 'rev-parse', nestedRef)).toBe(base);
        git(repoRoot, 'remote', 'remove', 'origin');
        git(repoRoot, 'config', '--unset-all', 'core.hooksPath');
      }
      if (bookkeeping || pinPrefix || replace) {
        // Retry the same nested write, replacing only its blocking transaction hook.
        const hook = installGitHook('reference-transaction', 'exit 0');
        // Worktree creation triggers several transactions. Keep the nested write,
        // but don't spend the restart budget launching no-op Git Bash hooks.
        if (step === 'nested worktree') rmSync(hook);
      }
      // The leader-writing hook would move HEAD underneath the retrying merge.
      if (['merge', 'ORIG_HEAD', 'leader ref', 'nested ref', 'nested ref options'].includes(step)) git(repoRoot, 'config', '--unset-all', 'core.hooksPath');
      expect(existsSync(join(gitDir, 'HEAD.lock'))).toBe(false);
      if (deferredCleanup) {
        // The reservation must stay linked to its owner until startup recovery.
        expect(existsSync(indexLock)).toBe(true);
        expect(checkout).toBe(true);
      } else {
        expect(existsSync(indexLock)).toBe(false);
      }
      expect(existsSync(join(gitDir, 'ORIG_HEAD.lock'))).toBe(false);
      // A persisted observation alone cannot establish the worker's base after restart.
      config.drainTimeoutMs = process.platform === 'win32' ? 30_000 : 10_000;
      const recovered = await start();
      if (checkout) {
        // Bounded shutdown cleanup may defer a large checkout to startup recovery.
        // Files already moved remain in their interrupted directory and the rest
        // are preserved by the next recovery before the merger is reused.
        const saved = readdirSync(dirname(merger)).filter(name => name.startsWith('merger-interrupted-'));
        expect(saved.length).toBeGreaterThanOrEqual(1);
        const preserved = new Map<string, string>();
        for (const directory of saved) {
          for (const name of readdirSync(join(dirname(merger), directory))) {
            preserved.set(name, readFileSync(join(dirname(merger), directory, name), 'utf-8'));
          }
        }
        expect(preserved.get('a-first.txt')?.trim()).toBe('first');
        for (const name of additionalNames) {
          expect(existsSync(join(merger, name))).toBe(false);
          expect(preserved.get(name)).toBe(`addition ${name}\n`);
        }
        expect(readFileSync(join(merger, 'README.md'), 'utf-8')).toBe('# test repo\n');
        expect(readFileSync(join(merger, 'notes.txt'), 'utf-8')).toBe('untracked notes\n');
      }
      await recovered.registerWorker(worker.name);
      expect(await drain(recovered)).toEqual({
        unmerged: [{ workerName: worker.name, reason: 'worker-base-unknown' }],
      });
      expect(fixture.getBranchSha(worker.branch)).toBe(sha);
      const restarted = await start();
      await restarted.registerWorker(worker.name, base);
      expect(await drain(restarted)).toEqual({ unmerged: [] });
      expect(existsSync(indexLock)).toBe(false);
      expect(ancestryStatus(sha)).toBe(0);
      if (nested) expect(existsSync(nestedLock)).toBe(false);
      if (replace) expect(git(repoRoot, 'rev-parse', nestedRef)).toBe(newBlob);
      if (bookkeeping && !packedDeletion && !packedCreation) expect(fixture.getBranchSha('bookkeeping')).toBe(sha);
      if (packedCreation) {
        expect(git(repoRoot, 'rev-parse', bookkeepingRef)).toBe(base);
        expect(readFileSync(packedRefs, 'utf8')).toContain(`${base} ${bookkeepingRef}`);
        expect(existsSync(packedRefs + '.lock')).toBe(false);
        expect(existsSync(packedRefs + '.new')).toBe(false);
      }
      if (packedDeletion) {
        expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', bookkeepingRef)).toBe('');
        expect(readFileSync(packedRefs, 'utf8')).not.toContain(` ${bookkeepingRef}\n`);
        expect(existsSync(packedRefs + '.lock')).toBe(false);
        expect(existsSync(packedRefs + '.new')).toBe(false);
      }
      if (pinPrefix) {
        expect(fixture.getBranchSha('x')).toBe(sha);
        expect(fixture.getBranchSha('x-pin/y')).toBe(sha);
        expect(existsSync(pinPrefixLock)).toBe(false);
      }
      if (checkout) {
        expect(git(repoRoot, 'show', leaderRef + ':a-first.txt')).toBe('first');
        expect(git(repoRoot, 'show', leaderRef + ':z-slow.bin')).toBe('pending work');
        for (const name of additionalNames) expect(readFileSync(join(merger, name), 'utf-8')).toBe(`addition ${name}\n`);
        expect(readFileSync(join(merger, 'README.md'), 'utf-8')).toBe('# test repo\n');
        expect(readFileSync(join(merger, 'notes.txt'), 'utf-8')).toBe('untracked notes\n');
      }
      expect(git(merger, 'diff', '--cached', '--name-only', 'HEAD')).toBe('');
    },
    process.platform === 'win32' ? 90_000 : 30_000,
  );

  it.skipIf(process.platform !== 'linux')('recovers an interrupted final leader checkout without leaving untracked residue', async () => {
    const { repoRoot, leaderBranch } = config;
    const base = fixture.getBranchSha(leaderBranch);
    config.drainTimeoutMs = 3000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const worker = fixture.workers[0];
    await fixture.commitFile(worker.name, '.gitattributes', 'z-slow.bin filter=slow\n');
    await fixture.commitFile(worker.name, 'a-first.txt', 'first\n');
    const sha = await fixture.commitFile(worker.name, 'z-slow.bin', 'pending work\n');
    writeFileSync(join(repoRoot, 'notes.txt'), 'leader notes\n');
    const filter = join(repoRoot, '..', 'leader-slow-filter');
    const pidFile = join(repoRoot, '..', 'leader-slow.pids');
    writeFileSync(filter, [
      '#!/bin/sh',
      'cat',
      'if [ "$PWD" -ef "$OMC_TEST_LEADER" ]; then',
      '  grep -q "^first" a-first.txt || exit 1',
      '  [ "$(cat /proc/$PPID/comm)" = git ] && [ /proc/$PPID/cwd -ef "$OMC_TEST_LEADER" ] || exit 1',
      '  trap \'[ /proc/$PPID/cwd -ef "$OMC_TEST_LEADER" ] && kill -CONT "$PPID"\' EXIT',
      '  kill -STOP "$PPID" || exit 1',
      '  trap "" TERM',
      '  touch "$OMC_TEST_PID_FILE.started"',
      '  sleep 5',
      '  touch "$OMC_TEST_PID_FILE.finished"',
      'fi',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('OMC_TEST_LEADER', repoRoot);
    vi.stubEnv('OMC_TEST_FILTER', filter);
    vi.stubEnv('OMC_TEST_PID_FILE', pidFile);
    git(repoRoot, 'config', 'filter.slow.smudge', 'exec "$OMC_TEST_FILTER"');

    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: worker.name, reason: 'drain-timeout' }],
    });
    expect(existsSync(pidFile + '.started')).toBe(true);
    expect(existsSync(pidFile + '.finished')).toBe(false);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'a-first.txt'))).toBe(false);
    expect(readFileSync(join(repoRoot, 'notes.txt'), 'utf8')).toBe('leader notes\n');
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('# test repo\n');
    const saved = readdirSync(dirname(repoRoot)).filter(name => name.startsWith(basename(repoRoot) + '-interrupted-'));
    expect(saved).toHaveLength(1);
    expect(readFileSync(join(dirname(repoRoot), saved[0], 'a-first.txt'), 'utf8').trim()).toBe('first');

    git(repoRoot, 'config', '--unset-all', 'filter.slow.smudge');
    config.drainTimeoutMs = 10_000;
    const restarted = await start();
    await restarted.registerWorker(worker.name, base);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(base);
    expect(readFileSync(join(repoRoot, 'a-first.txt'), 'utf8')).toBe('first\n');
    expect(readFileSync(join(repoRoot, 'notes.txt'), 'utf8')).toBe('leader notes\n');
  }, 30000);

  it.skipIf(process.platform !== 'linux')('recovers a tracked file modified by an interrupted final leader checkout and permits retry', async () => {
    const { repoRoot, leaderBranch } = config;
    const base = fixture.getBranchSha(leaderBranch);
    config.drainTimeoutMs = 3000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const worker = fixture.workers[0];
    await fixture.commitFile(worker.name, '.gitattributes', 'z-slow.bin filter=slow\n');
    await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');
    const sha = await fixture.commitFile(worker.name, 'z-slow.bin', 'pending work\n');
    const { pidFile } = installLeaderCheckoutStop('tracked-edited', [
      '  grep -q "# worker edit" README.md || exit 1',
    ]);

    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: worker.name, reason: 'drain-timeout' }] });
    expect(existsSync(pidFile + '.started')).toBe(true);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('# test repo\n');

    git(repoRoot, 'config', '--unset-all', 'filter.slow.smudge');
    config.drainTimeoutMs = 10_000;
    const restarted = await start();
    await restarted.registerWorker(worker.name, base);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('# worker edit\n');
  }, 30000);

  it.skipIf(process.platform !== 'linux')('preserves a user edit to a tracked file before the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const worker = fixture.workers[0];
    await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');
    writeFileSync(join(repoRoot, 'README.md'), '# user edit before\n');

    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: worker.name, reason: 'leader-blocked' }] });
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('# user edit before\n');
  });

  it.skipIf(process.platform !== 'linux')('preserves a concurrent user edit and a partially written added file after an interrupted leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    const base = fixture.getBranchSha(leaderBranch);
    config.drainTimeoutMs = 3000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const worker = fixture.workers[0];
    await fixture.commitFile(worker.name, '.gitattributes', 'z-slow.bin filter=slow\n');
    await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');
    await fixture.commitFile(worker.name, 'zz-partial.txt', 'complete\n');
    await fixture.commitFile(worker.name, 'z-slow.bin', 'pending work\n');
    const { pidFile } = installLeaderCheckoutStop('concurrent-edit', [
      '  grep -q "# worker edit" README.md || exit 1',
      '  printf "# user edit during\\n" > README.md',
      '  printf "partial" > zz-partial.txt',
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let outcome: Awaited<ReturnType<typeof drain>>;
    let warnings = '';
    try {
      outcome = await drain(handle);
    } finally {
      warnings = warn.mock.calls.flat().join('\n');
      warn.mockRestore();
    }

    expect(outcome).toEqual({ unmerged: [{ workerName: worker.name, reason: 'drain-timeout' }] });
    expect(existsSync(pidFile + '.started')).toBe(true);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('# user edit during\n');
    expect(readFileSync(join(repoRoot, 'zz-partial.txt'), 'utf8')).toBe('partial');
    expect(warnings).toContain('README.md');
    expect(warnings).toContain('zz-partial.txt');
    git(repoRoot, 'config', '--unset-all', 'filter.slow.smudge');
  }, 30000);

  it.skipIf(process.platform !== 'linux')('preserves a user edit made by a smudge filter during interrupted leader checkout recovery', async () => {
    const { repoRoot, leaderBranch } = config;
    commit(repoRoot, '.gitattributes', 'README.md filter=recover\nz-slow.bin filter=slow\n');
    const worker = fixture.workers[0];
    git(worker.worktreePath, 'reset', '--hard', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    config.drainTimeoutMs = 3000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');
    await fixture.commitFile(worker.name, 'z-slow.bin', 'pending work\n');
    const { pidFile } = installLeaderCheckoutStop('recovery-edit', [
      '  grep -q "# worker edit" README.md || exit 1',
    ]);
    const filter = join(repoRoot, '..', 'recovery-edit-smudge');
    const counter = join(repoRoot, '..', 'recovery-edit-counter');
    writeFileSync(filter, [
      '#!/bin/sh',
      'content=$(cat)',
      'if [ "$PWD" -ef "$OMC_TEST_LEADER" ] && [ "$content" = "# test repo" ]; then',
      '  if [ -e "$OMC_TEST_RECOVER_COUNTER" ]; then',
      "    printf '# user edit during recovery\\n' > README.md",
      '  else',
      '    : > "$OMC_TEST_RECOVER_COUNTER"',
      '  fi',
      'fi',
      'printf "%s\\n" "$content"',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('OMC_TEST_RECOVER_FILTER', filter);
    vi.stubEnv('OMC_TEST_RECOVER_COUNTER', counter);
    git(repoRoot, 'config', 'filter.recover.smudge', 'exec "$OMC_TEST_RECOVER_FILTER"');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let outcome: Awaited<ReturnType<typeof drain>>;
    let warnings = '';
    try {
      outcome = await drain(handle);
    } finally {
      warnings = warn.mock.calls.flat().join('\n');
      warn.mockRestore();
    }

    expect(outcome).toEqual({ unmerged: [{ workerName: worker.name, reason: 'drain-timeout' }] });
    expect(existsSync(pidFile + '.started')).toBe(true);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('# user edit during recovery\n');
    expect(warnings).toContain('README.md');
    git(repoRoot, 'config', '--unset-all', 'filter.slow.smudge');
  }, 30000);

  it.skipIf(process.platform !== 'linux')('recovers a CRLF-converted added file after an interrupted leader checkout and permits retry', async () => {
    const { repoRoot, leaderBranch } = config;
    const base = fixture.getBranchSha(leaderBranch);
    config.drainTimeoutMs = 3000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const worker = fixture.workers[0];
    await fixture.commitFile(worker.name, '.gitattributes', 'a-crlf.txt text eol=crlf\nz-slow.bin filter=slow\n');
    await fixture.commitFile(worker.name, 'a-crlf.txt', 'line one\nline two\n');
    const sha = await fixture.commitFile(worker.name, 'z-slow.bin', 'pending work\n');
    installLeaderCheckoutStop('crlf-added', [
      '  test -f a-crlf.txt || exit 1',
    ]);

    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: worker.name, reason: 'drain-timeout' }] });
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'a-crlf.txt'))).toBe(false);
    const saved = readdirSync(dirname(repoRoot)).filter(name => name.startsWith(basename(repoRoot) + '-interrupted-'));
    expect(saved).toHaveLength(1);
    expect(readFileSync(join(dirname(repoRoot), saved[0], 'a-crlf.txt'), 'utf8')).toBe('line one\r\nline two\r\n');

    git(repoRoot, 'config', '--unset-all', 'filter.slow.smudge');
    config.drainTimeoutMs = 10_000;
    const restarted = await start();
    await restarted.registerWorker(worker.name, base);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'a-crlf.txt'), 'utf8')).toBe('line one\r\nline two\r\n');
  }, 30000);

  it.skipIf(process.platform !== 'linux')('recovers a CRLF-converted tracked file after an interrupted leader checkout and permits retry', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.gitattributes'), 'a-tracked.txt text eol=crlf\n');
    writeFileSync(join(repoRoot, 'a-tracked.txt'), 'line one\nline two\n');
    git(repoRoot, 'add', '.gitattributes', 'a-tracked.txt');
    git(repoRoot, 'commit', '-m', 'Track CRLF file');
    unlinkSync(join(repoRoot, 'a-tracked.txt'));
    git(repoRoot, 'checkout', '--', 'a-tracked.txt');
    expect(readFileSync(join(repoRoot, 'a-tracked.txt'), 'utf8')).toBe('line one\r\nline two\r\n');
    const worker = fixture.workers[0];
    git(worker.worktreePath, 'reset', '--hard', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    config.drainTimeoutMs = 3000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile(worker.name, '.gitattributes', 'a-tracked.txt text eol=crlf\nz-slow.bin filter=slow\n');
    await fixture.commitFile(worker.name, 'a-tracked.txt', 'changed one\nchanged two\n');
    const sha = await fixture.commitFile(worker.name, 'z-slow.bin', 'pending work\n');
    installLeaderCheckoutStop('crlf-tracked', [
      '  grep -q "changed one" a-tracked.txt || exit 1',
    ]);

    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: worker.name, reason: 'drain-timeout' }] });
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(readFileSync(join(repoRoot, '.gitattributes'), 'utf8')).toBe('a-tracked.txt text eol=crlf\n');
    expect(readFileSync(join(repoRoot, 'a-tracked.txt'), 'utf8')).toBe('line one\r\nline two\r\n');

    git(repoRoot, 'config', '--unset-all', 'filter.slow.smudge');
    config.drainTimeoutMs = 10_000;
    const restarted = await start();
    await restarted.registerWorker(worker.name, base);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'a-tracked.txt'), 'utf8')).toBe('changed one\r\nchanged two\r\n');
  }, 30000);

  it.skipIf(process.platform !== 'linux')('recovers a leader index left at the merge commit by a hung prepared ref hook', async () => {
    const { repoRoot, leaderBranch } = config;
    commit(repoRoot, 'gone.txt', 'gone\n');
    const base = fixture.getBranchSha(leaderBranch);
    config.drainTimeoutMs = 3000;
    const worker = fixture.workers[0];
    git(worker.worktreePath, 'reset', '--hard', leaderBranch);
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');
    git(worker.worktreePath, 'rm', '-q', 'gone.txt');
    git(worker.worktreePath, 'commit', '-qm', 'Remove gone file');
    const sha = await fixture.commitFile(worker.name, 'pending.txt', 'pending work\n');
    const marker = join(repoRoot, '..', 'prepared-hook-started');
    vi.stubEnv('OMC_TEST_HOOK_STARTED', marker);
    const hook = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] || exit 0',
      'while read -r old new name; do',
      `  if [ "$name" = "refs/heads/${leaderBranch}" ] && [ "$old" != "$new" ]; then`,
      '    touch "$OMC_TEST_HOOK_STARTED"',
      '    sleep 5',
      '  fi',
      'done',
    ].join('\n'));

    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: worker.name, reason: 'drain-timeout' }] });
    expect(existsSync(marker)).toBe(true);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);

    unlinkSync(hook);
    config.drainTimeoutMs = 10_000;
    const restarted = await start();
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('# test repo\n');
    expect(readFileSync(join(repoRoot, 'gone.txt'), 'utf8')).toBe('gone\n');
    expect(existsSync(join(repoRoot, 'pending.txt'))).toBe(false);
    expect(git(repoRoot, 'status', '--porcelain', '--', '.', ':(exclude).omc')).toBe('');

    await restarted.registerWorker(worker.name, base);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('# worker edit\n');
    expect(existsSync(join(repoRoot, 'gone.txt'))).toBe(false);
  }, 30000);

  it.skipIf(process.platform !== 'linux')('keeps an interrupted leader checkout journal when recovery runs out of budget and finishes on retry', async () => {
    const { repoRoot, leaderBranch } = config;
    const initial = await start();
    const merger = initial.getState().mergerWorktreePath;
    await drain(initial);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const names = Array.from({ length: 40 }, (_, index) => `tracked-${String(index).padStart(2, '0')}.txt`);
    for (const file of names) writeFileSync(join(repoRoot, file), `base ${file}\n`);
    git(repoRoot, 'add', '--', ...names);
    git(repoRoot, 'commit', '-qm', 'Add tracked files');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    for (const file of names) writeFileSync(join(repoRoot, file), `changed ${file}\n`);
    git(repoRoot, 'commit', '-qam', 'Change tracked files');
    const commit = git(repoRoot, 'rev-parse', 'HEAD');
    // Interrupted after the index write: HEAD and index at base, files at the merge commit.
    git(repoRoot, 'reset', '-q', base);

    const scratchName = 'omc-drain-ABC123';
    const scratch = join(dir, scratchName);
    const lock = join(dir, 'index.lock');
    const owner = spawnSync('git', ['--version']).pid;
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: owner, name: scratchName }));
    writeFileSync(join(scratch, 'git-pid'), String(owner));
    writeFileSync(join(scratch, 'index'), readFileSync(join(dir, 'index')));
    const journal = JSON.stringify({ worktree: repoRoot, base, commit, candidates: [], tracked: names });
    writeFileSync(join(scratch, 'leader-checkout.json'), journal);
    linkSync(join(scratch, 'owner'), lock);
    // Read from inside the clock mock: a file moved aside for its restore counts as not yet restored.
    const restoredCount = () => names.filter(file => {
      try {
        return readFileSync(join(repoRoot, file), 'utf8') === `base ${file}\n`;
      } catch {
        return false;
      }
    }).length;

    // The budget expires once 20 files are back at base, in the middle of the restore loop.
    const now = Date.now();
    const deadline = now + 60_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (restoredCount() >= 20 ? deadline + 1 : now));
    try {
      recoverDrainReservation(dir, `refs/heads/${leaderBranch}`, deadline);
    } finally {
      clock.mockRestore();
    }
    expect(restoredCount()).toBeGreaterThan(0);
    expect(restoredCount()).toBeLessThan(names.length);
    expect(readFileSync(join(scratch, 'leader-checkout.json'), 'utf8')).toBe(journal);
    expect(existsSync(lock)).toBe(true);

    recoverDrainReservation(dir, `refs/heads/${leaderBranch}`);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    for (const file of names) expect(readFileSync(join(repoRoot, file), 'utf8')).toBe(`base ${file}\n`);
    expect(git(repoRoot, 'status', '--porcelain', '--', ...names)).toBe('');
  }, 30000);

  it.skipIf(process.platform !== 'linux')('leaves the index and every journaled file untouched when the leader edits a path without staging it', async () => {
    const { repoRoot, leaderBranch } = config;
    const initial = await start();
    const merger = initial.getState().mergerWorktreePath;
    await drain(initial);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    writeFileSync(join(repoRoot, 'lead.txt'), 'lead base\n');
    writeFileSync(join(repoRoot, 'other.txt'), 'other base\n');
    git(repoRoot, 'add', 'lead.txt', 'other.txt');
    git(repoRoot, 'commit', '-qm', 'Add tracked files');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    writeFileSync(join(repoRoot, 'lead.txt'), 'lead commit\n');
    writeFileSync(join(repoRoot, 'other.txt'), 'other commit\n');
    git(repoRoot, 'commit', '-qam', 'Change tracked files');
    const commitSha = git(repoRoot, 'rev-parse', 'HEAD');
    // Interrupted state: HEAD at base, index and files at the merge commit.
    git(repoRoot, 'reset', '-q', '--soft', base);
    // The leader edits lead.txt after the interruption without staging it.
    writeFileSync(join(repoRoot, 'lead.txt'), 'leader edit\n');
    const indexBefore = git(repoRoot, 'ls-files', '-s');

    const scratchName = 'omc-drain-ABC123';
    const scratch = join(dir, scratchName);
    const lock = join(dir, 'index.lock');
    const owner = spawnSync('git', ['--version']).pid;
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: owner, name: scratchName }));
    writeFileSync(join(scratch, 'git-pid'), String(owner));
    writeFileSync(join(scratch, 'index'), readFileSync(join(dir, 'index')));
    writeFileSync(join(scratch, 'leader-checkout.json'), JSON.stringify({
      worktree: repoRoot, base, commit: commitSha, candidates: [], tracked: ['lead.txt', 'other.txt'],
    }));
    linkSync(join(scratch, 'owner'), lock);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let warnings = '';
    try {
      recoverDrainReservation(dir, `refs/heads/${leaderBranch}`);
    } finally {
      warnings = warn.mock.calls.flat().join('\n');
      warn.mockRestore();
    }

    expect(git(repoRoot, 'ls-files', '-s')).toBe(indexBefore);
    expect(readFileSync(join(repoRoot, 'lead.txt'), 'utf8')).toBe('leader edit\n');
    expect(readFileSync(join(repoRoot, 'other.txt'), 'utf8')).toBe('other commit\n');
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(existsSync(lock)).toBe(false);
    expect(warnings).toContain('lead.txt');
    expect(warnings).toContain('other.txt');
  }, 30000);

  it.skipIf(process.platform !== 'linux')('restores the index and both journaled files to base when a smudge filter is slow', async () => {
    const { repoRoot, leaderBranch } = config;
    const initial = await start();
    const merger = initial.getState().mergerWorktreePath;
    await drain(initial);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    // The smudge filter takes 6 s, so the restore runs well past a short budget.
    git(repoRoot, 'config', 'filter.slow.smudge', 'sleep 6; cat');
    git(repoRoot, 'config', 'filter.slow.clean', 'cat');
    writeFileSync(join(repoRoot, '.gitattributes'), 'slow.txt filter=slow\n');
    writeFileSync(join(repoRoot, 'plain.txt'), 'plain base\n');
    writeFileSync(join(repoRoot, 'slow.txt'), 'slow base\n');
    git(repoRoot, 'add', '--', '.gitattributes', 'plain.txt', 'slow.txt');
    git(repoRoot, 'commit', '-qm', 'Add tracked files');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    writeFileSync(join(repoRoot, 'plain.txt'), 'plain commit\n');
    writeFileSync(join(repoRoot, 'slow.txt'), 'slow commit\n');
    git(repoRoot, 'commit', '-qam', 'Change tracked files');
    const commit = git(repoRoot, 'rev-parse', 'HEAD');
    // Interrupted after the index write: HEAD at base, index and files at the merge commit.
    git(repoRoot, 'reset', '-q', '--soft', base);

    const scratchName = 'omc-drain-ABC123';
    const scratch = join(dir, scratchName);
    const lock = join(dir, 'index.lock');
    const owner = spawnSync('git', ['--version']).pid;
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: owner, name: scratchName }));
    writeFileSync(join(scratch, 'git-pid'), String(owner));
    writeFileSync(join(scratch, 'index'), readFileSync(join(dir, 'index')));
    writeFileSync(join(scratch, 'leader-checkout.json'), JSON.stringify({
      worktree: repoRoot, base, commit, candidates: [], tracked: ['plain.txt', 'slow.txt'],
    }));
    linkSync(join(scratch, 'owner'), lock);

    recoverDrainReservation(dir, `refs/heads/${leaderBranch}`, Date.now() + 60_000);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(repoRoot, 'diff-index', '--cached', '--name-only', base)).toBe('');
    expect(readFileSync(join(repoRoot, 'plain.txt'), 'utf8')).toBe('plain base\n');
    expect(readFileSync(join(repoRoot, 'slow.txt'), 'utf8')).toBe('slow base\n');
    expect(git(repoRoot, 'status', '--porcelain', '--', 'plain.txt', 'slow.txt')).toBe('');
  }, 30000);
});
