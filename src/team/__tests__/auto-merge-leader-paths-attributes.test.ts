import { beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, useMergeFixture, withFailingGit } from './helpers/merge-fixture.js';

describe('auto-merge leader path settings', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, leaderPolicy, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

    it('reads a .git-relative core.attributesFile from the leader in the merger', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'shared.txt'), 'base\n');
    git(repoRoot, 'add', 'shared.txt');
    git(repoRoot, 'commit', '-m', 'add shared file');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(repoRoot, '.git', 'merge-attrs'), 'shared.txt merge=leaderkeep\n');
    git(repoRoot, 'config', 'merge.leaderkeep.driver', 'true');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.attributesFile', '.git/merge-attrs');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    context.commit(repoRoot, 'shared.txt', 'leader\n');
    const sha = await fixture.commitFile(worker.name, 'shared.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:shared.txt`)).toBe('leader');
  });
  it('materializes a tracked core.attributesFile before converting a new merger checkout', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), 'data.txt filter=omcsmudge\n');
    git(repoRoot, 'add', '--', 'data.txt', 'zzz-attrs');
    git(repoRoot, 'commit', '-m', 'add data and tracked attributes');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.omcsmudge.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.omcsmudge.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'zzz-attrs'));
    installGitHook('pre-merge-commit', '[ "$(cat data.txt)" = "S:base" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('materializes a tracked core.attributesFile through a symlink target before converting', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), 'data.txt filter=omcsmudge\n');
    symlinkSync('zzz-attrs', join(repoRoot, 'attr-link'));
    git(repoRoot, 'add', '--', 'data.txt', 'zzz-attrs', 'attr-link');
    git(repoRoot, 'commit', '-m', 'add data and tracked attributes symlink');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.omcsmudge.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.omcsmudge.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'attr-link'));
    installGitHook('pre-merge-commit', '[ "$(cat data.txt)" = "S:base" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('materializes a tracked core.attributesFile through a symlink chain and symlinked parent directory', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), 'data.txt filter=omcsmudge\n');
    mkdirSync(join(repoRoot, 'attrs-dir'));
    symlinkSync('../zzz-attrs', join(repoRoot, 'attrs-dir', 'real.attrs'));
    symlinkSync('attrs-dir', join(repoRoot, 'aaa-link'));
    git(repoRoot, 'add', '--', 'data.txt', 'zzz-attrs', 'attrs-dir/real.attrs', 'aaa-link');
    git(repoRoot, 'commit', '-m', 'add tracked attributes symlink chain');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.omcsmudge.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.omcsmudge.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'aaa-link', 'real.attrs'));
    installGitHook('pre-merge-commit', '[ "$(cat data.txt)" = "S:base" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32').each(['relative', 'absolute'])('never writes through a tracked attributes symlink that leaves the merger worktree (%s target)', async (kind) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const outside = join(repoRoot, '.omc', 'team', config.teamName, 'outside-attrs');
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, 'sentinel\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    symlinkSync(kind === 'relative' ? '../outside-attrs' : outside, join(repoRoot, 'escape-attrs'));
    git(repoRoot, 'add', '--', 'data.txt', 'escape-attrs');
    git(repoRoot, 'commit', '-m', 'add escaping tracked attributes symlink');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'escape-attrs'));
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(outside, 'utf-8')).toBe('sentinel\n');
  });

  it.skipIf(process.platform === 'win32')('skips a tracked attributes symlink loop without writing or hanging', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    symlinkSync('loop-b', join(repoRoot, 'loop-a'));
    symlinkSync('loop-a', join(repoRoot, 'loop-b'));
    git(repoRoot, 'add', '--', 'data.txt', 'loop-a', 'loop-b');
    git(repoRoot, 'commit', '-m', 'add looping tracked attributes symlink');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'loop-a'));
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('throws when reading the attributes tree fails', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), 'data.txt filter=omcsmudge\n');
    symlinkSync('zzz-attrs', join(repoRoot, 'attr-link'));
    git(repoRoot, 'add', '--', 'data.txt', 'zzz-attrs', 'attr-link');
    git(repoRoot, 'commit', '-m', 'add data and tracked attributes symlink');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'attr-link'));

    await withFailingGit(repoRoot, '-c core.hooksPath=/dev/null read-tree --empty', async () => {
      await expect(start()).rejects.toThrow();
    });
  });

  it.skipIf(process.platform === 'win32').each([
    'retargeted link', 'link to regular file', 'regular file to link', 'parent-directory link',
  ])('refreshes a tracked core.attributesFile before converting an existing merger (%s)', async (kind) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const oldAttrs = '0-data.txt filter=oldfilter\n';
    const newAttrs = '0-data.txt filter=newfilter\n';
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'old-attrs'), oldAttrs);
    writeFileSync(join(repoRoot, 'new-attrs'), newAttrs);
    let attributesPath: string;
    if (kind === 'parent-directory link') {
      mkdirSync(join(repoRoot, 'olddir'));
      mkdirSync(join(repoRoot, 'newdir'));
      writeFileSync(join(repoRoot, 'olddir', 'real.attrs'), oldAttrs);
      writeFileSync(join(repoRoot, 'newdir', 'real.attrs'), newAttrs);
      symlinkSync('olddir', join(repoRoot, 'aaa-link'));
      attributesPath = join(repoRoot, 'aaa-link', 'real.attrs');
    } else if (kind === 'regular file to link') {
      writeFileSync(join(repoRoot, 'attr-link'), oldAttrs);
      attributesPath = join(repoRoot, 'attr-link');
    } else {
      symlinkSync('old-attrs', join(repoRoot, 'attr-link'));
      attributesPath = join(repoRoot, 'attr-link');
    }
    git(repoRoot, 'add', '--', '0-data.txt', 'old-attrs', 'new-attrs');
    if (kind === 'parent-directory link') git(repoRoot, 'add', '--', 'olddir', 'newdir', 'aaa-link');
    else git(repoRoot, 'add', '--', 'attr-link');
    git(repoRoot, 'commit', '-m', 'base data and tracked attributes');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.oldfilter.clean', "sed 's/^OLD://'");
    git(repoRoot, 'config', 'filter.oldfilter.smudge', "sed 's/^/OLD:/'");
    git(repoRoot, 'config', 'filter.newfilter.clean', "sed 's/^NEW://'");
    git(repoRoot, 'config', 'filter.newfilter.smudge', "sed 's/^/NEW:/'");
    git(repoRoot, 'config', 'core.attributesFile', attributesPath);
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "NEW:leader" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    if (kind === 'parent-directory link') {
      unlinkSync(join(repoRoot, 'aaa-link'));
      symlinkSync('newdir', join(repoRoot, 'aaa-link'));
      git(repoRoot, 'add', '--', 'aaa-link');
    } else if (kind === 'link to regular file') {
      unlinkSync(join(repoRoot, 'attr-link'));
      writeFileSync(join(repoRoot, 'attr-link'), newAttrs);
      git(repoRoot, 'add', '--', 'attr-link');
    } else {
      unlinkSync(join(repoRoot, 'attr-link'));
      symlinkSync('new-attrs', join(repoRoot, 'attr-link'));
      git(repoRoot, 'add', '--', 'attr-link');
    }
    writeFileSync(join(repoRoot, '0-data.txt'), 'leader\n');
    git(repoRoot, 'add', '--', '0-data.txt');
    git(repoRoot, 'commit', '-m', 'retarget tracked attributes');
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('materializes a tracked core.attributesFile through link/.. before the link exists in the merge checkout', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    mkdirSync(join(repoRoot, 'old', 'deep'), { recursive: true });
    writeFileSync(join(repoRoot, 'old', 'attrs'), 'data.txt filter=omcsmudge\n');
    writeFileSync(join(repoRoot, 'old', 'deep', 'keep.txt'), 'keep\n');
    symlinkSync('old/deep', join(repoRoot, 'link'));
    git(repoRoot, 'add', '--', 'data.txt', 'old/attrs', 'old/deep/keep.txt', 'link');
    git(repoRoot, 'commit', '-m', 'add data and tracked attributes behind link parent');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.omcsmudge.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.omcsmudge.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', `${repoRoot}/link/../attrs`);
    installGitHook('pre-merge-commit', '[ "$(cat data.txt)" = "S:base" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('reads a tracked relative core.attributesFile from the candidate tree', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'shared.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'merge.attrs'), 'shared.txt omcattr=leader\n');
    git(repoRoot, 'add', 'shared.txt', 'merge.attrs');
    git(repoRoot, 'commit', '-m', 'base files');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.attributesFile', 'merge.attrs');
    const seen = join(repoRoot, '..', 'tracked-attr-seen');
    installGitHook('pre-merge-commit', [
      'seen=$(git check-attr omcattr -- shared.txt)',
      `printf '%s' "$seen" > ${JSON.stringify(seen)}`,
      `[ "$seen" = "shared.txt: omcattr: worker" ] || exit 1`,
    ].join('\n'));
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'merge.attrs', 'shared.txt omcattr=worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(seen, 'utf-8')).toBe('shared.txt: omcattr: worker');
  });

  it('applies an untracked relative core.attributesFile from the leader checkout', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'shared.txt'), 'base\n');
    git(repoRoot, 'add', 'shared.txt');
    git(repoRoot, 'commit', '-m', 'base file');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(repoRoot, 'local.attrs'), 'shared.txt omcattr=local\n');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.attributesFile', 'local.attrs');
    const seen = join(repoRoot, '..', 'untracked-attr-seen');
    installGitHook('pre-merge-commit', [
      'seen=$(git check-attr omcattr -- shared.txt)',
      `printf '%s' "$seen" > ${JSON.stringify(seen)}`,
      `[ "$seen" = "shared.txt: omcattr: local" ] || exit 1`,
    ].join('\n'));
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(seen, 'utf-8')).toBe('shared.txt: omcattr: local');
  });
  it.skipIf(process.platform === 'win32')('materializes a tracked attributes path that revisits a symlink after ..', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    mkdirSync(join(repoRoot, 'real'));
    writeFileSync(join(repoRoot, 'real', 'zzz-attrs'), '0-data.txt filter=omcsmudge\n');
    symlinkSync('real', join(repoRoot, 'link'));
    git(repoRoot, 'add', '--', '0-data.txt', 'real/zzz-attrs', 'link');
    git(repoRoot, 'commit', '-m', 'add data and revisited attributes symlink');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.omcsmudge.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.omcsmudge.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', `${join(repoRoot, 'link')}/../link/zzz-attrs`);
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "S:base" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('writes a final tracked attributes symlink as a plain file when core.symlinks is false', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), '0-data.txt filter=omcsmudge\n');
    symlinkSync('zzz-attrs', join(repoRoot, 'attr-link'));
    git(repoRoot, 'add', '--', '0-data.txt', 'zzz-attrs', 'attr-link');
    git(repoRoot, 'commit', '-m', 'add data and tracked attributes symlink');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.omcsmudge.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.omcsmudge.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'attr-link'));
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'core.symlinks', 'false');
    unlinkSync(join(repoRoot, 'attr-link'));
    git(repoRoot, 'checkout', '--force', '--', 'attr-link');
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "base" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, '0-data.txt'), 'utf-8')).toBe('base\n');
  });

  it.skipIf(process.platform === 'win32')('treats a middle tracked attributes symlink as missing when core.symlinks is false', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    mkdirSync(join(repoRoot, 'real'));
    writeFileSync(join(repoRoot, 'real', 'zzz-attrs'), '0-data.txt filter=omcsmudge\n');
    symlinkSync('real', join(repoRoot, 'link'));
    git(repoRoot, 'add', '--', '0-data.txt', 'real/zzz-attrs', 'link');
    git(repoRoot, 'commit', '-m', 'add data and tracked attributes directory symlink');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.omcsmudge.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.omcsmudge.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', `${join(repoRoot, 'link')}/zzz-attrs`);
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'core.symlinks', 'false');
    unlinkSync(join(repoRoot, 'link'));
    git(repoRoot, 'checkout', '--force', '--', 'link');
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "base" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, '0-data.txt'), 'utf-8')).toBe('base\n');
  });

  it.skipIf(process.platform === 'win32')('follows a final tracked attributes symlink when core.symlinks is true', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), '0-data.txt filter=omcsmudge\n');
    symlinkSync('zzz-attrs', join(repoRoot, 'attr-link'));
    git(repoRoot, 'add', '--', '0-data.txt', 'zzz-attrs', 'attr-link');
    git(repoRoot, 'commit', '-m', 'add data and tracked attributes symlink');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.omcsmudge.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.omcsmudge.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'attr-link'));
    git(repoRoot, 'config', 'core.symlinks', 'true');
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "S:base" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('replaces a tracked symlink parent with the target tree directory before converting', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    mkdirSync(join(repoRoot, 'old'));
    writeFileSync(join(repoRoot, 'old', 'attrs'), '0-data.txt filter=oldfilter\n');
    symlinkSync('old', join(repoRoot, 'zzz-link'));
    git(repoRoot, 'add', '--', '0-data.txt', 'old/attrs', 'zzz-link');
    git(repoRoot, 'commit', '-m', 'base data and tracked attributes symlink parent');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.oldfilter.clean', "sed 's/^OLD://'");
    git(repoRoot, 'config', 'filter.oldfilter.smudge', "sed 's/^/OLD:/'");
    git(repoRoot, 'config', 'filter.newfilter.clean', "sed 's/^NEW://'");
    git(repoRoot, 'config', 'filter.newfilter.smudge', "sed 's/^/NEW:/'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'zzz-link', 'attrs'));
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "NEW:leader" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    unlinkSync(join(repoRoot, 'zzz-link'));
    mkdirSync(join(repoRoot, 'zzz-link'));
    writeFileSync(join(repoRoot, 'zzz-link', 'attrs'), '0-data.txt filter=newfilter\n');
    git(repoRoot, 'add', '-A', '--', 'zzz-link');
    writeFileSync(join(repoRoot, '0-data.txt'), 'leader\n');
    git(repoRoot, 'add', '--', '0-data.txt');
    git(repoRoot, 'commit', '-m', 'replace symlink parent with directory');
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('applies checkout filters to a tracked attributes file before converting', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), '0-data.txt filter=oldfilter\n');
    git(repoRoot, 'add', '--', '0-data.txt', 'zzz-attrs');
    git(repoRoot, 'commit', '-m', 'base data and tracked attributes file');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.oldfilter.clean', "sed 's/^OLD://'");
    git(repoRoot, 'config', 'filter.oldfilter.smudge', "sed 's/^/OLD:/'");
    git(repoRoot, 'config', 'filter.expand.clean', 'sed \'s|0-data.txt filter=newfilter|TOKEN|\'');
    git(repoRoot, 'config', 'filter.expand.smudge', 'sed \'s|TOKEN|0-data.txt filter=newfilter|\'');
    git(repoRoot, 'config', 'filter.newfilter.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'filter.newfilter.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'zzz-attrs'));
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "S:leader" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, '.gitattributes'), 'zzz-attrs filter=expand\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), 'TOKEN\n');
    writeFileSync(join(repoRoot, '0-data.txt'), 'leader\n');
    git(repoRoot, 'add', '--', '.gitattributes', 'zzz-attrs', '0-data.txt');
    git(repoRoot, 'commit', '-m', 'expand the tracked attributes file');
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32').each(['regular file', 'symlink'])('replaces a tracked attributes directory with a %s before converting', async (kind) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    mkdirSync(join(repoRoot, 'zzz-attrs'));
    writeFileSync(join(repoRoot, 'zzz-attrs', 'keep.txt'), 'keep\n');
    git(repoRoot, 'add', '--', '0-data.txt', 'zzz-attrs');
    git(repoRoot, 'commit', '-m', 'base data and tracked attributes directory');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.oldfilter.clean', "sed 's/^OLD://'");
    git(repoRoot, 'config', 'filter.oldfilter.smudge', "sed 's/^/OLD:/'");
    git(repoRoot, 'config', 'filter.newfilter.clean', "sed 's/^NEW://'");
    git(repoRoot, 'config', 'filter.newfilter.smudge', "sed 's/^/NEW:/'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'zzz-attrs'));
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "NEW:leader" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    git(repoRoot, 'rm', '-r', '-q', '--', 'zzz-attrs');
    if (kind === 'regular file') {
      writeFileSync(join(repoRoot, 'zzz-attrs'), '0-data.txt filter=newfilter\n');
      git(repoRoot, 'add', '--', 'zzz-attrs');
    } else {
      writeFileSync(join(repoRoot, 'new-attrs'), '0-data.txt filter=newfilter\n');
      symlinkSync('new-attrs', join(repoRoot, 'zzz-attrs'));
      git(repoRoot, 'add', '--', 'new-attrs', 'zzz-attrs');
    }
    writeFileSync(join(repoRoot, '0-data.txt'), 'leader\n');
    git(repoRoot, 'add', '--', '0-data.txt');
    git(repoRoot, 'commit', '-m', 'replace attributes directory');
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('applies eol conversion to a tracked attributes file before converting', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), '0-data.txt filter=oldfilter\n');
    git(repoRoot, 'add', '--', '0-data.txt', 'zzz-attrs');
    git(repoRoot, 'commit', '-m', 'base data and tracked attributes file');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.oldfilter.clean', "sed 's/^OLD://'");
    git(repoRoot, 'config', 'filter.oldfilter.smudge', "sed 's/^/OLD:/'");
    git(repoRoot, 'config', 'filter.newfilter.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'filter.newfilter.smudge', "od -An -tx1 zzz-attrs | grep -q ' 0d' || exit 1; sed 's/^/S:/'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'zzz-attrs'));
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "S:leader" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, '.gitattributes'), 'zzz-attrs text eol=crlf\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), '0-data.txt filter=newfilter\n');
    writeFileSync(join(repoRoot, '0-data.txt'), 'leader\n');
    git(repoRoot, 'add', '--', '.gitattributes', 'zzz-attrs', '0-data.txt');
    git(repoRoot, 'commit', '-m', 'line ending conversion on the attributes file');
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('materializes a changed executable mode on a tracked attributes file before converting', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), '0-data.txt filter=oldfilter\n');
    git(repoRoot, 'add', '--', '0-data.txt', 'zzz-attrs');
    git(repoRoot, 'commit', '-m', 'base data and tracked attributes file');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.oldfilter.clean', "sed 's/^OLD://'");
    git(repoRoot, 'config', 'filter.oldfilter.smudge', "sed 's/^/OLD:/'");
    git(repoRoot, 'config', 'filter.newfilter.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'filter.newfilter.smudge', "[ -x zzz-attrs ] || exit 1; sed 's/^/S:/'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'zzz-attrs'));
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "S:leader" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, 'zzz-attrs'), '0-data.txt filter=newfilter\n');
    chmodSync(join(repoRoot, 'zzz-attrs'), 0o755);
    writeFileSync(join(repoRoot, '0-data.txt'), 'leader\n');
    git(repoRoot, 'add', '--', 'zzz-attrs', '0-data.txt');
    git(repoRoot, 'commit', '-m', 'executable attributes file');
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('runs a tracked filter program on the attributes file in a new and an existing merger', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'expand'), "#!/bin/sh\nsed 's|TOKEN|0-data.txt filter=content|'\n");
    chmodSync(join(repoRoot, '0-tools', 'expand'), 0o755);
    writeFileSync(join(repoRoot, '.gitattributes'), 'zzz-attrs filter=attrs\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), 'TOKEN\n');
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    git(repoRoot, 'add', '--', '.gitattributes', '0-tools/expand', 'zzz-attrs', '0-data.txt');
    git(repoRoot, 'commit', '-m', 'attributes file expanded by a tracked program');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.attrs.smudge', './0-tools/expand');
    git(repoRoot, 'config', 'filter.attrs.clean', "sed 's|0-data.txt filter=content|TOKEN|'");
    git(repoRoot, 'config', 'filter.attrs.required', 'true');
    git(repoRoot, 'config', 'filter.content.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.content.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'zzz-attrs'));
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "S:$(git show HEAD:0-data.txt)" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'worker\n');
    await handle.pollOnce();
    expect(ancestryStatus(first)).toBe(0);

    context.commit(repoRoot, '0-data.txt', 'leader\n');
    const second = await fixture.commitFile(worker.name, 'second.txt', 'worker\n');
    await handle.pollOnce();
    expect(ancestryStatus(second)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('applies the rules a self-filtering attributes file has through link/.. after its own filter ran', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    mkdirSync(join(repoRoot, 'real', 'deep'), { recursive: true });
    writeFileSync(join(repoRoot, 'real', 'zzz-attrs'), 'zzz-attrs filter=attrs\nTOKEN\n');
    writeFileSync(join(repoRoot, 'real', 'deep', 'keep.txt'), 'keep\n');
    symlinkSync('real/deep', join(repoRoot, 'link'));
    git(repoRoot, 'add', '--', '0-data.txt', 'real/zzz-attrs', 'real/deep/keep.txt', 'link');
    git(repoRoot, 'commit', '-m', 'attributes source behind link parent that filters itself');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.attrs.smudge', "sed 's|TOKEN|0-data.txt filter=content|'");
    git(repoRoot, 'config', 'filter.attrs.clean', "sed 's|0-data.txt filter=content|TOKEN|'");
    git(repoRoot, 'config', 'filter.content.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.content.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', `${repoRoot}/link/../zzz-attrs`);
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "S:$(git show HEAD:0-data.txt)" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('applies the rules an attributes file has after its own filter ran', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'zzz-attrs'), 'zzz-attrs filter=attrs\nTOKEN\n');
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    git(repoRoot, 'add', '--', 'zzz-attrs', '0-data.txt');
    git(repoRoot, 'commit', '-m', 'attributes file that filters itself');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.attrs.smudge', "sed 's|TOKEN|0-data.txt filter=content|'");
    git(repoRoot, 'config', 'filter.attrs.clean', "sed 's|0-data.txt filter=content|TOKEN|'");
    git(repoRoot, 'config', 'filter.content.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.content.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'zzz-attrs'));
    installGitHook('pre-merge-commit', '[ "$(cat 0-data.txt)" = "S:$(git show HEAD:0-data.txt)" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const first = await fixture.commitFile(worker.name, 'first.txt', 'worker\n');
    await handle.pollOnce();
    expect(ancestryStatus(first)).toBe(0);

    context.commit(repoRoot, '0-data.txt', 'leader\n');
    const second = await fixture.commitFile(worker.name, 'second.txt', 'worker\n');
    await handle.pollOnce();
    expect(ancestryStatus(second)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('runs no extra checkout hook for a tracked attributes file', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '0-data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'zzz-attrs'), '0-data.txt filter=content\n');
    git(repoRoot, 'add', '--', '0-data.txt', 'zzz-attrs');
    git(repoRoot, 'commit', '-m', 'data and tracked attributes');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.content.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.content.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'zzz-attrs'));
    const log = join(repoRoot, '.git', 'checkout-hook.log');
    // A file checkout passes 0; the hook sees the converted file only after the whole checkout.
    installGitHook('post-checkout', `echo "$3 $(cat 0-data.txt)" >> '${log}'; [ "$3" = 1 ]`);
    const handle = await start();
    expect(readFileSync(log, 'utf-8')).toBe('1 S:base\n');
    await handle.registerWorker(worker.name, base);
    context.commit(repoRoot, '0-data.txt', 'leader\n');
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    const lines = readFileSync(log, 'utf-8').trim().split('\n');
    expect(lines.filter((line) => !line.startsWith('1 S:'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('uses a core.attributesFile that a tracked link leads to and only the leader has', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    symlinkSync('private-attrs', join(repoRoot, 'attr-link'));
    git(repoRoot, 'add', '--', 'data.txt', 'attr-link');
    git(repoRoot, 'commit', '-m', 'add data and a link to private attributes');
    writeFileSync(join(repoRoot, 'private-attrs'), 'data.txt filter=omcsmudge\n');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'filter.omcsmudge.smudge', "sed 's/^/S:/'");
    git(repoRoot, 'config', 'filter.omcsmudge.clean', "sed 's/^S://'");
    git(repoRoot, 'config', 'core.attributesFile', join(repoRoot, 'attr-link'));
    installGitHook('pre-merge-commit', '[ "$(cat data.txt)" = "S:base" ] || exit 1');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });
});
