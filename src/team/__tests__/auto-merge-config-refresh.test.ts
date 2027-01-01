import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

describe('auto-merge configuration refresh', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, commit, events, installGitHook, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it.each([
    ['uses repository config changed by the checkout hook that a merger of an older version runs', true],
    ['does not run the checkout hook before the candidate merge', false],
  ])('%s', async (_name, older) => {
    const { repoRoot, leaderBranch } = config;
    const name = git(repoRoot, 'config', 'user.name');
    const handle = await start();
    const worker = fixture.workers[0];
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    if (older) git(handle.getState().mergerWorktreePath, 'symbolic-ref', 'HEAD', `refs/heads/${leaderBranch}`);
    installGitHook('post-checkout', 'git config --local user.name "Checkout Hook"');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'log', '-1', '--format=%an', `refs/heads/${leaderBranch}`)).toBe(older ? 'Checkout Hook' : name);
  });

  it('re-reads repository config changed by candidate merge hooks before advanceLeader', async () => {
    const { repoRoot } = config;
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    const worker = fixture.workers[0];
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    const hooks = join(repoRoot, 'fixture-hooks');
    installGitHook('pre-merge-commit', 'git config --local user.name "Merge Hook"');
    writeFileSync(join(hooks, 'post-merge'), [
      '#!/bin/sh',
      'git config user.name > "$0.seen"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(hooks, 'post-merge.seen'), 'utf8').trim()).toBe('Merge Hook');
  });

  it('lets a merge driver read back the user.name it sets during the preview and candidate merge', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '.gitattributes'), 'shared.txt merge=recheck\n');
    writeFileSync(join(repoRoot, 'shared.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'shared.txt');
    git(repoRoot, 'commit', '-m', 'add shared file');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const driver = join(repoRoot, '..', 'merge-driver.sh');
    writeFileSync(driver, [
      '#!/bin/sh',
      'git config --local user.name "Merge Driver"',
      'seen=$(git config --get user.name)',
      'if [ "$seen" != "Merge Driver" ]; then exit 1; fi',
      'printf "driver merge\\n" > "$2"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', 'merge.recheck.driver', `sh ${driver} %O %A %B %L %P`);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    commit(repoRoot, 'shared.txt', 'leader\n');
    const workerSha = await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(workerSha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:shared.txt`)).toBe('driver merge');
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(['--no-commit', '--edit', '-e'])('commits the merge without an editor when the leader has %s in its merge options', async (option) => {
    vi.stubEnv('GIT_EDITOR', 'false');
    const { repoRoot, leaderBranch } = config;
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, option);
    const handle = await start();
    const worker = fixture.workers[0];
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('filters an unchanged leader mergeOptions setting for the pinned candidate merge', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '.gitattributes'), 'shared.txt merge=recheck\n');
    writeFileSync(join(repoRoot, 'shared.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'shared.txt');
    git(repoRoot, 'commit', '-m', 'add shared file');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const counter = join(repoRoot, '..', 'driver.calls');
    const driver = join(repoRoot, '..', 'merge-options-driver.sh');
    writeFileSync(driver, [
      '#!/bin/sh',
      `n=$(cat ${JSON.stringify(counter)} 2>/dev/null || echo 0)`,
      'n=$((n + 1))',
      `echo "$n" > ${JSON.stringify(counter)}`,
      'if [ "$n" = 1 ]; then printf "driver merge\\n" > "$2"; exit 0; fi',
      'git config --local branch.HEAD.mergeOptions "--no-commit"',
      'seen=$(git config --get branch.HEAD.mergeOptions)',
      'if [ "$seen" != "--no-commit" ]; then exit 1; fi',
      'printf "driver merge\\n" > "$2"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', 'merge.recheck.driver', `sh ${driver} %O %A %B %L %P`);
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, '--no-edit');
    git(repoRoot, 'config', 'branch.HEAD.mergeOptions', '--no-edit');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    commit(repoRoot, 'shared.txt', 'leader\n');
    const workerSha = await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(workerSha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:shared.txt`)).toBe('driver merge');
  });

  it('lets a pre-merge-commit hook write and read user.name with --worktree when an onbranch include repeats it', async () => {
    const { repoRoot } = config;
    const policy = leaderPolicy();
    git(repoRoot, 'config', 'extensions.worktreeConfig', 'true');
    git(repoRoot, 'config', '--file', policy, 'user.name', 'Test User');
    const handle = await start();
    const worker = fixture.workers[0];
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    installGitHook('pre-merge-commit', [
      'git config --worktree user.name "Hook Worktree User"',
      'seen=$(git config --get user.name)',
      '[ "$seen" = "Hook Worktree User" ] || exit 1',
    ].join('\n'));

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('keeps a signature-verifying leader mergeOptions override over a differently-cased branch.head setting', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(leaderBranch);
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, '--verify-signatures');
    git(repoRoot, 'config', 'branch.head.mergeOptions', '--verify-signatures');
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'unsigned.txt', 'unsigned worker commit\n');

    await handle.pollOnce();

    expect(git(handle.getState().mergerWorktreePath, 'rev-parse', 'HEAD')).toBe(base);
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict', worker: worker.name }));
    expect(await drain(handle)).toEqual({ unmerged: [{ workerName: worker.name, reason: 'merge-conflict' }] });
  });

  it('filters unchanged conversion settings for the merger worktree add', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '.gitattributes'), 'smoke.txt filter=mutate\n');
    writeFileSync(join(repoRoot, 'smoke.txt'), 'content\n');
    git(repoRoot, 'add', '.gitattributes', 'smoke.txt');
    git(repoRoot, 'commit', '-m', 'add filtered file');
    const marker = join(repoRoot, '..', 'smudge-seen');
    const smudge = join(repoRoot, '..', 'smudge.sh');
    writeFileSync(smudge, [
      '#!/bin/sh',
      'git config --local filter.mutate.smudge "changed"',
      'seen=$(git config --get filter.mutate.smudge)',
      `printf '%s\\n' "$seen" > ${JSON.stringify(marker)}`,
      'if [ "$seen" != "changed" ]; then',
      `  git config --local filter.mutate.smudge ${JSON.stringify(`sh ${smudge}`)}`,
      '  exit 1',
      'fi',
      `git config --local filter.mutate.smudge ${JSON.stringify(`sh ${smudge}`)}`,
      'cat',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', 'filter.mutate.smudge', `sh ${smudge}`);
    git(repoRoot, 'config', 'filter.mutate.clean', 'cat');

    await start();

    expect(readFileSync(marker, 'utf8').trim()).toBe('changed');
  });
});
