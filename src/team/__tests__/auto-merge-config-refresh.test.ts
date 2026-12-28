import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

describe('auto-merge configuration refresh', () => {
  const context = useMergeFixture();
  const { start, ancestryStatus, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it('uses repository config changed by the merger checkout hook for the candidate merge', async () => {
    const { repoRoot, leaderBranch } = config;
    const handle = await start();
    const worker = fixture.workers[0];
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    installGitHook('post-checkout', 'git config --local user.name "Checkout Hook"');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'log', '-1', '--format=%an', `refs/heads/${leaderBranch}`)).toBe('Checkout Hook');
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
});
