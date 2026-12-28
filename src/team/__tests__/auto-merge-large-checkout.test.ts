import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

const LONG_DIR = Array.from({ length: 5 }, (_, index) => `${index}${'x'.repeat(170)}`).join('/');
const LONG_COUNT = 2800;

function commitLongFiles(repoRoot: string, workerBranch: string, base: string): string {
  const indexPath = join(repoRoot, '.git', `long-test-index-${process.pid}-${Date.now()}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexPath };
  try {
    execFileSync('git', ['read-tree', base], { cwd: repoRoot, env, stdio: 'pipe' });
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: repoRoot, input: 'long file\n', encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    let indexInfo = '';
    for (let index = 0; index < LONG_COUNT; index++) {
      indexInfo += `100644 ${blob} 0\t${LONG_DIR}/file-${String(index).padStart(4, '0')}\0`;
    }
    execFileSync('git', ['update-index', '-z', '--index-info'], {
      cwd: repoRoot, env, input: indexInfo, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
    const tree = execFileSync('git', ['write-tree'], { cwd: repoRoot, env, encoding: 'utf-8', stdio: 'pipe' }).trim();
    const commit = execFileSync('git', ['commit-tree', tree, '-p', base, '-m', 'add long paths'], {
      cwd: repoRoot, env, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    git(repoRoot, 'update-ref', `refs/heads/${workerBranch}`, commit);
    return commit;
  } finally {
    rmSync(indexPath, { force: true });
  }
}

describe('auto-merge large leader checkout', () => {
  const context = useMergeFixture();
  const { start, events, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  function totalPathArgumentBytes(): number {
    let bytes = 0;
    for (let index = 0; index < LONG_COUNT; index++) {
      bytes += Buffer.byteLength(`:(literal)${LONG_DIR}/file-${String(index).padStart(4, '0')}`) + 1;
    }
    return bytes;
  }

  it.skipIf(process.platform === 'win32')('publishes a merge whose arguments exceed 2 MB and diff-tree output exceeds 1 MiB', async () => {
    expect(totalPathArgumentBytes()).toBeGreaterThan(2 * 1024 * 1024);
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const workerSha = commitLongFiles(repoRoot, worker.branch, base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(git(repoRoot, 'merge-base', '--is-ancestor', workerSha, `refs/heads/${config.leaderBranch}`)).toBe('');
    expect(readFileSync(join(repoRoot, LONG_DIR, 'file-0000'), 'utf8')).toBe('long file\n');
    expect(git(repoRoot, 'status', '--porcelain', '--', LONG_DIR)).toBe('');
  }, 120_000);

  it.skipIf(process.platform === 'win32')('leaves a rejected merge of many long paths in the checkout', async () => {
    expect(totalPathArgumentBytes()).toBeGreaterThan(2 * 1024 * 1024);
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const workerSha = commitLongFiles(repoRoot, worker.branch, base);
    const marker = join(repoRoot, '.git', 'hook-refused');
    installGitHook('reference-transaction', [
      '[ "$1" = prepared ] || exit 0',
      'while read old new ref; do',
      `  if [ "$ref" = "refs/heads/${leaderBranch}" ] && [ "$old" != "$new" ]; then`,
      `    touch ${JSON.stringify(marker)}`,
      '    echo "refused $ref" >&2',
      '    exit 1',
      '  fi',
      'done',
    ].join('\n'));
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(existsSync(marker)).toBe(true);
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(existsSync(join(repoRoot, LONG_DIR, 'file-0000'))).toBe(true);
    expect(readFileSync(join(repoRoot, LONG_DIR, 'file-0000'), 'utf8')).toBe('long file\n');
    expect(git(repoRoot, 'write-tree')).toBe(git(repoRoot, 'rev-parse', `${workerSha}^{tree}`));
    const blocked = events().find(event => event.type === 'leader_blocked');
    const reason = String(blocked?.reason);
    expect(reason).toContain('refused');
    expect(reason).toContain('leader branch did not move');
    expect(reason).toContain('nothing was undone');
    expect(reason).toContain(`git -C ${repoRoot} status`);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  }, 120_000);
});
