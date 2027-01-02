import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';
import { createCommandCwdHelpers, nativeDiffQuiet, writeProcessFilterScript } from './helpers/leader-command-cwd-fixture.js';

describe('auto-merge leader command working directory', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  const { commandDirectorySetting } = createCommandCwdHelpers({
    get fixture() { return fixture; },
    get config() { return config; },
    start, events, ancestryStatus, leaderPolicy,
  });

    it('mentions omc.autoMergeCommandDirectory when a risky filter fails at startup', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), 'data.txt filter=fail\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.fail.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.fail.smudge', 'cat; cd .git && cat extra >/dev/null');
    git(repoRoot, 'config', '--file', policy, 'filter.fail.required', 'true');
    await expect(start()).rejects.toThrow(/smudge filter[\s\S]*git config omc\.autoMergeCommandDirectory leader/);
  });

  it('mentions omc.autoMergeCommandDirectory when a risky merge driver fails', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), 'data.txt merge=fail\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'merge.fail.driver', 'cd .git && cat extra >/dev/null');
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, 'data.txt'), 'leader\n');
    git(repoRoot, 'commit', '-am', 'leader data');
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict' }));
    const inbox = join(repoRoot, '.omc', 'state', 'team', fixture.teamName, 'leader', 'inbox.md');
    expect(readFileSync(inbox, 'utf-8')).toContain('git config omc.autoMergeCommandDirectory leader');
  });

  it('does not mention omc.autoMergeCommandDirectory for a plain conflict', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '.gitattributes'), 'data.txt filter=ok\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.ok.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.ok.smudge', 'cat; : "$OMC_TEST_UNSET"');
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, 'data.txt'), 'leader\n');
    git(repoRoot, 'commit', '-am', 'leader data');
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict' }));
    expect(JSON.stringify(events())).not.toContain('omc.autoMergeCommandDirectory');
  });

  it('stops with a clear error for an unknown omc.autoMergeCommandDirectory value', async () => {
    commandDirectorySetting('bogus');
    await expect(start()).rejects.toThrow(/omc\.autoMergeCommandDirectory.*auto.*leader.*merge/i);
  });

  it('mentions omc.autoMergeCommandDirectory when a risky filter left in the merger fails', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.fail.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.fail.smudge', 'cat; cat "$OMC_TEST_MISSING_PATH"');
    git(repoRoot, 'config', '--file', policy, 'filter.fail.required', 'true');
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=fail\n');
    git(worker.worktreePath, 'add', '.gitattributes');
    git(worker.worktreePath, 'commit', '-m', 'add failing filter');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict' }));
    expect(JSON.stringify(events())).toContain('omc.autoMergeCommandDirectory');
    const inbox = join(repoRoot, '.omc', 'state', 'team', fixture.teamName, 'leader', 'inbox.md');
    expect(readFileSync(inbox, 'utf-8')).toContain('omc.autoMergeCommandDirectory');
  });

  it('does not mention omc.autoMergeCommandDirectory when nothing fails', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.ok.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.ok.smudge', 'cat; : "$OMC_TEST_UNSET"');
    git(repoRoot, 'config', '--file', policy, 'filter.ok.required', 'true');
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=ok\n');
    git(worker.worktreePath, 'add', '.gitattributes');
    git(worker.worktreePath, 'commit', '-m', 'add working filter');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(JSON.stringify(events())).not.toContain('omc.autoMergeCommandDirectory');
    const inbox = join(repoRoot, '.omc', 'state', 'team', fixture.teamName, 'leader', 'inbox.md');
    expect(readFileSync(inbox, 'utf-8')).not.toContain('omc.autoMergeCommandDirectory');
  });
});

describe('auto-merge leader command working directory with a space and quote', () => {
  const context = useMergeFixture({ workerCount: 1, repoDir: "repo with space and 'quote'" });
  const { start, events, ancestryStatus, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it('runs a leader-private filter from a leader checkout whose path has a space and quote', async () => {
    const { repoRoot, leaderBranch } = config;
    expect(repoRoot).toContain("space and 'quote'");
    writeFileSync(join(repoRoot, '.git', 'space-tail'), '.git/space-line\n');
    writeFileSync(join(repoRoot, '.git', 'space-smudge'), '#!/bin/sh\ncat\ncat .git/space-tail\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=space\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.space.clean', "grep -v '^.git/space-line$'");
    git(repoRoot, 'config', '--file', policy, 'filter.space.smudge', '.git/space-smudge');
    git(repoRoot, 'config', '--file', policy, 'filter.space.required', 'true');
    rmSync(join(repoRoot, 'data.txt'), { force: true });
    git(repoRoot, 'checkout', '--', 'data.txt');
    expect(nativeDiffQuiet(repoRoot, 'data.txt')).toBe(0);

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });
});

describe('auto-merge leader command in a directory with a Git placeholder in its name', () => {
  const context = useMergeFixture({ repoDir: 'repo%f' });
  const { start, events, ancestryStatus, leaderPolicy } = context;

  it.each(['filter', 'process filter', 'merge driver'])('runs a %s from the leader checkout', async (kind) => {
    const { repoRoot, leaderBranch } = context.config;
    const worker = context.fixture.workers[0];
    const policy = leaderPolicy();
    const configure = (key: string, value: string): string => git(repoRoot, 'config', '--file', policy, key, value);
    configure('omc.autoMergeCommandDirectory', 'leader');
    if (kind === 'filter') {
      for (const direction of ['clean', 'smudge']) configure(`filter.custom.${direction}`, 'cat');
    } else if (kind === 'process filter') {
      writeProcessFilterScript(repoRoot, join(repoRoot, '..', 'process.log'));
      configure('filter.custom.process', 'node .git/process-filter.cjs');
    } else {
      configure('merge.custom.driver', 'cp %B %A');
    }
    configure('filter.custom.required', String(kind !== 'merge driver'));
    writeFileSync(join(repoRoot, '.gitattributes'), `data.txt ${kind === 'merge driver' ? 'merge' : 'filter'}=custom\n`);
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    if (kind === 'merge driver') {
      writeFileSync(join(repoRoot, 'data.txt'), 'leader\n');
      git(repoRoot, 'commit', '-am', 'leader data');
    }
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await context.fixture.commitFile(worker.name, 'data.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });
});
