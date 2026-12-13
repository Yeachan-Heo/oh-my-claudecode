import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHook } from 'node:async_hooks';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { recoverDrainReservation } from '../drain-git.js';
import { startWindowsDrainGit } from '../windows-drain-git.js';

describe('Team drain Git operations', () => {
  const { setup, cleanup, start, drain, ancestryStatus, events, git, commit, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  it.skipIf(process.platform !== 'win32')('closes the Windows Job when the runtime exits during a blocked Git command', async () => {
    const runtime = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
    const launch = childProcess.spawn;
    const spy = vi.spyOn(childProcess, 'spawn').mockImplementationOnce((command, args, options) => {
      const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le')
        .replace(`::WatchRuntime(${process.pid})`, `::WatchRuntime(${runtime.pid})`);
      return launch(command, [...args.slice(0, -1), Buffer.from(script, 'utf16le').toString('base64')], options);
    });
    syncBuiltinESMExports();
    const host = startWindowsDrainGit(process.env);
    try {
      const result = host.run(config.repoRoot, ['-c', 'alias.block=!touch waiting && sleep 30', 'block'])
        .catch(error => error);
      await vi.waitFor(() => expect(existsSync(join(config.repoRoot, 'waiting'))).toBe(true), { timeout: 10000 });
      runtime.kill();
      await expect(result).resolves.toMatchObject({ message: 'Windows Git drain host exited' });
    } finally {
      runtime.kill();
      await host.stop();
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  }, 15000);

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
    // Stop at the first yield after reset. Only the drain fetch ignores the refmap.
    let stopping: ReturnType<typeof drain> | undefined;
    const handoff = createHook({
      after() {
        if (!existsSync(hook + '.ready')) return;
        handoff.disable();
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
      const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
      const fault = script.replace(`::${operation}($job,`, `::${operation}([IntPtr]::Zero,`);
      const host = launch(command, [...args.slice(0, -1), Buffer.from(fault, 'utf16le').toString('base64')], {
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
    'nested packed foreign lock', 'nested packed shell alias foreign lock', 'nested packed shell alias trace off',
    'nested pin prefix', 'fetch', 'merge', 'merge checkout', 'merge checkout empty directory',
    'merge checkout nested directories', 'merge checkout oversized names', 'merge checkout refresh',
    'merge checkout limited buffer',
  ])(
    'bounds Git %s by the remaining drain budget and preserves the worker for restart',
    async (step) => {
      const { repoRoot, leaderBranch } = config;
      const worker = fixture.workers[0];
      const base = fixture.getBranchSha(leaderBranch);
      const nested = step.startsWith('nested ');
      // Nested transactions start a second Git and hook chain before writing
      // the PID marker. Scale both the deadline and blocking delay on Windows.
      const budget = process.platform === 'win32' ? (nested ? 8000 : 5000) : 1000;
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
      const packedDeletion = step === 'nested packed deletion';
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
      if (packedDeletion) {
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
        for (const name of additionalNames) {
          expect(existsSync(join(merger, name))).toBe(false);
          expect(readFileSync(join(dirname(merger), saved[0], name), 'utf-8')).toBe(`addition ${name}\n`);
        }
        expect(readFileSync(join(merger, 'README.md'), 'utf-8')).toBe('# test repo\n');
        expect(readFileSync(join(merger, 'notes.txt'), 'utf-8')).toBe('untracked notes\n');
      }
      if (step === 'reset' || checkout) git(repoRoot, 'config', '--unset-all', 'filter.slow.smudge');
      if (step === 'fetch' || step === 'merge') git(repoRoot, 'remote', 'remove', 'origin');
      if (push) {
        installGitHook('reference-transaction', 'exit 0');
        git(repoRoot, 'fetch', 'origin');
        expect(git(repoRoot, 'rev-parse', nestedRef)).toBe(base);
        git(repoRoot, 'remote', 'remove', 'origin');
        git(repoRoot, 'config', '--unset-all', 'core.hooksPath');
      }
      if (bookkeeping || pinPrefix || replace) {
        // Retry the same nested write, replacing only its blocking transaction hook.
        installGitHook('reference-transaction', 'exit 0');
      }
      // The leader-writing hook would move HEAD underneath the retrying merge.
      if (['merge', 'ORIG_HEAD', 'leader ref', 'nested ref', 'nested ref options'].includes(step)) git(repoRoot, 'config', '--unset-all', 'core.hooksPath');
      const gitDir = git(merger, 'rev-parse', '--absolute-git-dir');
      expect(existsSync(join(gitDir, 'HEAD.lock'))).toBe(false);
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
    process.platform === 'win32' ? 60_000 : 30_000,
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

  it.each([false, true])('drains a new commit on a registered worker without waiting for a poll (nested pin prefix: %s)', async (pinPrefix) => {
    if (process.platform !== 'win32') git(config.repoRoot, 'config', 'core.preferSymlinkRefs', 'true');
    const handle = await start();
    if (process.platform !== 'win32') {
      const dir = git(handle.getState().mergerWorktreePath, 'rev-parse', '--absolute-git-dir');
      expect(readlinkSync(join(dir, 'HEAD'))).toBe('refs/heads/' + config.leaderBranch);
    }
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    if (pinPrefix) {
      installGitHook('reference-transaction', 'cat >/dev/null');
      installGitHook('pre-merge-commit', [
        `git update-ref refs/heads/x ${sha} || exit 1`,
        `git update-ref refs/heads/x-pin/y ${sha}`,
      ].join('\n'));
    }

    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    if (pinPrefix) {
      expect(fixture.getBranchSha('x')).toBe(sha);
      expect(fixture.getBranchSha('x-pin/y')).toBe(sha);
      for (const ref of ['refs/heads/x', 'refs/heads/x-pin/y']) {
        expect(existsSync(git(config.repoRoot, 'rev-parse', '--path-format=absolute', '--git-path', ref + '.lock'))).toBe(false);
      }
    }
  });
});
