import { beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

describe('auto-merge merger creation hooks', () => {
  const context = useMergeFixture();
  const { start, events, installGitHook, ancestryStatus } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  function installNativePostCheckoutHook(): { log: string; zero: string; head: string } {
    const { repoRoot, leaderBranch } = config;
    const log = join(repoRoot, '..', 'post-checkout.log');
    const head = git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`);
    installGitHook('post-checkout', [
      'case "$1" in *[!0]*) exit 0;; esac',
      `echo "$1 $2 $3" >> ${JSON.stringify(log)}`,
    ].join('\n'));
    return { log, zero: '0'.repeat(head.length), head };
  }

  it.each([false, true])(
    'runs post-checkout once with native arguments when creating the merger (leader checked out: %s)',
    async noLeaderCheckout => {
      const { repoRoot } = config;
      if (noLeaderCheckout) git(repoRoot, 'checkout', '-b', 'other');
      const { log, zero, head } = installNativePostCheckoutHook();

      const handle = await start();

      expect(readFileSync(log, 'utf8')).toBe(`${zero} ${head} 1\n`);
      expect(handle.getState().mergerWorktreePath).toContain('merger');
    },
  );

  it("shows the leftover note when a rejecting hook says 'commit your changes'", async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'result.txt', 'worker');
    installGitHook('reference-transaction', [
      '[ "$1" = prepared ] || exit 0',
      'while read old new ref; do',
      `  if [ "$ref" = "refs/heads/${leaderBranch}" ] && [ "$old" != "$new" ]; then`,
      '    echo "refused $ref: commit your changes" >&2',
      '    exit 1',
      '  fi',
      'done',
    ].join('\n'));

    await handle.pollOnce();

    const reason = String(events().find(event => event.type === 'leader_blocked')?.reason);
    expect(reason).toContain('refused refs/heads/');
    expect(reason).toContain('Merged changes from ');
    expect(reason).toContain("may be left in the leader's files and index");
    expect(reason).toContain('nothing was undone');
  });

  it('does not claim changes were left when pre-existing user changes refuse the merge', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    writeFileSync(join(repoRoot, 'README.md'), '# local edit\n');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'README.md', '# worker edit\n');

    await handle.pollOnce();

    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('# local edit\n');
    const reason = String(events().find(event => event.type === 'leader_blocked')?.reason);
    expect(reason).toMatch(/local changes|overwritten/i);
    expect(reason).not.toContain('Merged changes from ');
    expect(reason).not.toContain('nothing was undone');
  });

  it.skipIf(process.platform === 'win32')(
    'honours a shared .git/hooks pre-merge-commit through a symlinked repository path',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      git(repoRoot, 'config', 'core.hooksPath', '.git/hooks');
      const hooksDir = join(repoRoot, '.git', 'hooks');
      mkdirSync(hooksDir, { recursive: true });
      const log = join(repoRoot, '..', 'pre-merge.log');
      writeFileSync(join(hooksDir, 'pre-merge-commit'), [
        '#!/bin/sh',
        `echo call >> ${JSON.stringify(log)}`,
        'echo "shared pre-merge validator refused" >&2',
        'exit 1',
      ].join('\n'), { mode: 0o755 });
      const base = git(repoRoot, 'rev-parse', 'HEAD');
      git(repoRoot, 'checkout', '--detach');
      const linkRoot = join(repoRoot, '..', 'linked-repo');
      symlinkSync(repoRoot, linkRoot);
      config.repoRoot = linkRoot;
      config.cwd = linkRoot;

      const handle = await start();
      await handle.registerWorker(worker.name, base);
      const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

      await handle.pollOnce();

      expect(readFileSync(log, 'utf8')).toBe('call\n');
      expect(ancestryStatus(sha)).toBe(1);
      expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    },
  );

  it.skipIf(process.platform === 'win32')(
    'forwards a relative .git/hooks symlink pointing outside the Git directory as absolute',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      git(repoRoot, 'config', 'core.hooksPath', '.git/hooks');
      const externalHooks = join(repoRoot, '..', 'external-hooks');
      const log = join(repoRoot, '..', 'external-pre-merge.log');
      mkdirSync(externalHooks, { recursive: true });
      writeFileSync(join(externalHooks, 'pre-merge-commit'), [
        '#!/bin/sh',
        `echo call >> ${JSON.stringify(log)}`,
        'exit 1',
      ].join('\n'), { mode: 0o755 });
      const hooksDir = join(repoRoot, '.git', 'hooks');
      rmSync(hooksDir, { recursive: true, force: true });
      symlinkSync(externalHooks, hooksDir);
      const base = git(repoRoot, 'rev-parse', 'HEAD');
      const handle = await start();
      await handle.registerWorker(worker.name, base);
      const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

      await handle.pollOnce();

      expect(readFileSync(log, 'utf8')).toBe('call\n');
      expect(ancestryStatus(sha)).toBe(1);
      expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    },
  );
});
