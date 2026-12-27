import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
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

  it('rolls back an added file when the fast-forward is refused', async () => {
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
    expect(existsSync(join(repoRoot, 'added.txt'))).toBe(false);
    expect(git(repoRoot, 'status', '--porcelain', '--', 'added.txt')).toBe('');
    expect(events()).toContainEqual(expect.objectContaining({ type: 'leader_blocked' }));
    const blocked = events().find(event => event.type === 'leader_blocked');
    expect(String(blocked?.reason)).toContain('refused');
    expect(String(blocked?.reason)).not.toContain('Could not roll back');
  });
});
