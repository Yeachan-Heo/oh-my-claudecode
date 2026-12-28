import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

const SHA256_SUPPORTED = (() => {
  const dir = join(tmpdir(), `omc-sha256-probe-${process.pid}-${Date.now()}`);
  try {
    execFileSync('git', ['init', '-q', '--object-format=sha256', dir], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe.skipIf(!SHA256_SUPPORTED)('auto-merge in a SHA-256 repository', () => {
  const context = useMergeFixture({ objectFormat: 'sha256' });
  const { start, events, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it('passes a zero old id matching the SHA-256 hash length to post-checkout on merger creation', async () => {
    const { repoRoot, leaderBranch } = config;
    const log = join(repoRoot, '..', 'sha256-post-checkout.log');
    installGitHook('post-checkout', [
      'case "$1" in *[!0]*) exit 0;; esac',
      `echo "$1 $2 $3" >> ${JSON.stringify(log)}`,
    ].join('\n'));
    const head = git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`);

    await start();

    expect(readFileSync(log, 'utf8')).toBe(`${'0'.repeat(64)} ${head} 1\n`);
  });

  it('leaves an added file when the fast-forward is refused', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    writeFileSync(join(worker.worktreePath, 'added.txt'), 'added\n');
    git(worker.worktreePath, 'add', 'added.txt');
    git(worker.worktreePath, 'commit', '-m', 'add file');
    installGitHook('reference-transaction', [
      '[ "$1" = prepared ] || exit 0',
      'while read old new ref; do',
      `  if [ "$ref" = "refs/heads/${leaderBranch}" ] && [ "$old" != "$new" ]; then`,
      '    echo "refused $ref" >&2',
      '    exit 1',
      '  fi',
      'done',
    ].join('\n'));
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(existsSync(join(repoRoot, 'added.txt'))).toBe(true);
    expect(readFileSync(join(repoRoot, 'added.txt'), 'utf8')).toBe('added\n');
    expect(git(repoRoot, 'write-tree')).toBe(git(repoRoot, 'rev-parse', `${worker.branch}^{tree}`));
    expect(git(repoRoot, 'status', '--porcelain', '--', 'added.txt')).toContain('added.txt');
    expect(events()).toContainEqual(expect.objectContaining({ type: 'leader_blocked' }));
    const blocked = events().find(event => event.type === 'leader_blocked');
    const reason = String(blocked?.reason);
    expect(reason).toContain('refused');
    expect(reason).toContain('leader branch did not move');
    expect(reason).toContain('nothing was undone');
    expect(reason).toContain(`git -C ${repoRoot} status`);
  });
});
