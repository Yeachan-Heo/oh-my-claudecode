import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

const TRACKED = ['README.md', 'delete.txt', 'mode.sh', 'added.txt'] as const;

describe('auto-merge leader rollback', () => {
  const context = useMergeFixture();
  const { start, events, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  function baseWithCandidate(): string {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'README.md'), '# base\n');
    writeFileSync(join(repoRoot, 'delete.txt'), 'delete me\n');
    writeFileSync(join(repoRoot, 'mode.sh'), '#!/bin/sh\n');
    chmodSync(join(repoRoot, 'mode.sh'), 0o644);
    git(repoRoot, 'add', 'README.md', 'delete.txt', 'mode.sh');
    git(repoRoot, 'commit', '-m', 'base files');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, 'README.md'), 'worker readme\n');
    git(worker.worktreePath, 'rm', 'delete.txt');
    writeFileSync(join(worker.worktreePath, 'added.txt'), 'added\n');
    if (process.platform !== 'win32') chmodSync(join(worker.worktreePath, 'mode.sh'), 0o755);
    git(worker.worktreePath, 'add', 'README.md', 'added.txt', 'mode.sh');
    git(worker.worktreePath, 'commit', '-m', 'worker files');
    return base;
  }

  function rejectLeaderFastForward(edit?: string): void {
    installGitHook('reference-transaction', [
      '[ "$1" = prepared ] || exit 0',
      'while read old new ref; do',
      `  if [ "$ref" = "refs/heads/${config.leaderBranch}" ] && [ "$old" != "$new" ]; then`,
      ...(edit ? [edit] : []),
      '    echo "refused $ref" >&2',
      '    exit 1',
      '  fi',
      'done',
    ].join('\n'));
  }

  function leaderState() {
    const { repoRoot, leaderBranch } = config;
    return {
      ref: git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`),
      head: git(repoRoot, 'rev-parse', 'HEAD'),
      index: git(repoRoot, 'ls-files', '--stage'),
      status: git(repoRoot, 'status', '--porcelain=v1', '--', ...TRACKED),
      files: Object.fromEntries(TRACKED.map(path => {
        const absolute = join(repoRoot, path);
        return [path, existsSync(absolute)
          ? { content: readFileSync(absolute, 'utf8'), executable: (statSync(absolute).mode & 0o100) !== 0 }
          : null];
      })),
    };
  }

  async function publishWithRejectingHook(base: string, edit?: string) {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward(edit);
    const before = leaderState();
    await handle.pollOnce();
    return { before, after: leaderState(), repoRoot, worker };
  }

  it('preserves identical staged content when the fast-forward is refused', async () => {
    const base = baseWithCandidate();
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, 'README.md'), 'worker readme\n');
    git(repoRoot, 'add', 'README.md');
    const { before, after } = await publishWithRejectingHook(base);

    expect(after).toEqual(before);
    expect(after.ref).toBe(base);
    expect(after.files['README.md']).toEqual({ content: 'worker readme\n', executable: false });
    expect(events()).toContainEqual(expect.objectContaining({ type: 'leader_blocked' }));
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('keeps staged content that was edited again and restores the other paths', async () => {
    const base = baseWithCandidate();
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, 'README.md'), 'worker readme\n');
    git(repoRoot, 'add', 'README.md');
    writeFileSync(join(repoRoot, 'README.md'), 'edited after staging\n');
    const { before, after } = await publishWithRejectingHook(base);

    expect(after).toEqual(before);
    expect(after.files['README.md']?.content).toBe('edited after staging\n');
    expect(after.files['added.txt']).toBeNull();
    expect(after.files['delete.txt']?.content).toBe('delete me\n');
  });

  it.each(['unstaged', 'untracked'])('preserves identical %s leader content at a merged path', async blocker => {
    const base = baseWithCandidate();
    const { repoRoot } = config;
    const path = blocker === 'unstaged' ? 'README.md' : 'added.txt';
    writeFileSync(join(repoRoot, path), blocker === 'unstaged' ? 'worker readme\n' : 'added\n');
    const { before, after } = await publishWithRejectingHook(base);

    expect(after).toEqual(before);
    expect(after.ref).toBe(base);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'leader_blocked' }));
  });

  it('preserves a staged deletion the merge also makes', async () => {
    const base = baseWithCandidate();
    const { repoRoot } = config;
    git(repoRoot, 'rm', 'delete.txt');
    const { before, after } = await publishWithRejectingHook(base);

    expect(after).toEqual(before);
    expect(after.files['delete.txt']).toBeNull();
    expect(after.index).not.toContain('delete.txt');
  });

  it.skipIf(process.platform === 'win32')('preserves a staged executable mode change', async () => {
    const base = baseWithCandidate();
    const { repoRoot } = config;
    chmodSync(join(repoRoot, 'mode.sh'), 0o755);
    git(repoRoot, 'add', 'mode.sh');
    const { before, after } = await publishWithRejectingHook(base);

    expect(after).toEqual(before);
    expect(after.files['mode.sh']).toEqual({ content: '#!/bin/sh\n', executable: true });
    expect(after.index).toContain('100755');
  });

  it.skipIf(process.platform === 'win32')('restores the previous mode after a rejected fast-forward', async () => {
    const base = baseWithCandidate();
    const { before, after } = await publishWithRejectingHook(base);

    expect(after).toEqual(before);
    expect(after.files['mode.sh']).toEqual({ content: '#!/bin/sh\n', executable: false });
    expect(after.index).toContain('100644');
  });

  it('leaves a user edit made while the hook runs untouched and blocks the checkout', async () => {
    const base = baseWithCandidate();
    const { before, after, repoRoot } = await publishWithRejectingHook(
      base,
      "    printf 'user edit during hook\\n' > README.md",
    );

    expect(after.ref).toBe(base);
    expect(after.head).toBe(base);
    expect(after.index).toBe(before.index);
    expect(after.files['README.md']).toEqual({ content: 'user edit during hook\n', executable: false });
    expect(after.files['added.txt']).toBeNull();
    expect(after.files['delete.txt']?.content).toBe('delete me\n');
    expect(after.status).toBe('M README.md');
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'leader_blocked',
      reason: expect.stringContaining('README.md'),
    }));
    const inbox = readFileSync(join(repoRoot, '.omc', 'state', 'team', config.teamName, 'leader', 'inbox.md'), 'utf8');
    expect(inbox).toContain('left it untouched');
  });

  it('refuses before merging when the leader checkout state cannot be read', async () => {
    const base = baseWithCandidate();
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward();
    const before = leaderState();
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const shimDir = join(repoRoot, '..', 'snapshot-shim');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      `real_git=${JSON.stringify(realGit)}`,
      'if [ "$1" = "ls-files" ]; then',
      '  for arg in "$@"; do',
      '    if [ "$arg" = "--stage" ]; then',
      '      echo "simulated snapshot read failure" >&2',
      '      exit 1',
      '    fi',
      '  done',
      'fi',
      'exec "$real_git" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    const originalPath = process.env.PATH;
    vi.stubEnv('PATH', `${shimDir}:${originalPath ?? ''}`);
    await handle.pollOnce();
    vi.stubEnv('PATH', originalPath ?? '');

    expect(leaderState()).toEqual(before);
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'leader_blocked',
      reason: expect.stringContaining('Could not record the leader checkout state before merging'),
    }));
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('does not delete through a symlink ancestor created by a rejecting hook', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(worker.worktreePath, 'generated'), { recursive: true });
    writeFileSync(join(worker.worktreePath, 'generated', 'new.txt'), 'candidate\n');
    git(worker.worktreePath, 'add', 'generated/new.txt');
    git(worker.worktreePath, 'commit', '-m', 'add generated file');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const external = join(repoRoot, '..', 'external');
    mkdirSync(external);
    writeFileSync(join(external, 'new.txt'), 'candidate\n');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward(`    rm -rf generated && ln -s ${JSON.stringify(external)} generated`);

    await handle.pollOnce();

    expect(existsSync(join(external, 'new.txt'))).toBe(true);
    expect(readFileSync(join(external, 'new.txt'), 'utf8')).toBe('candidate\n');
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'leader_blocked', reason: expect.stringContaining('generated/new.txt'),
    }));
  });

  it('keeps a hook edit removed by a clean filter', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const filterScript = join(repoRoot, '..', 'strip-filter.sh');
    writeFileSync(filterScript, "#!/bin/sh\nsed '/^# local:/d'\n", { mode: 0o755 });
    git(repoRoot, 'config', 'filter.strip.clean', `sh ${filterScript}`);
    git(repoRoot, 'config', 'filter.strip.smudge', 'cat');
    writeFileSync(join(repoRoot, '.gitattributes'), 'data.txt filter=strip\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, 'data.txt'), 'candidate\n');
    git(worker.worktreePath, 'add', 'data.txt');
    git(worker.worktreePath, 'commit', '-m', 'candidate data');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward("    printf '# local: hook\\n' >> data.txt");

    await handle.pollOnce();

    expect(readFileSync(join(repoRoot, 'data.txt'), 'utf8')).toBe('candidate\n# local: hook\n');
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'leader_blocked', reason: expect.stringContaining('data.txt'),
    }));
  });

  it.skipIf(process.platform === 'win32')('leaves an unchanged submodule alone on rollback', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const subrepo = join(repoRoot, '..', 'subrepo');
    mkdirSync(subrepo);
    git(subrepo, 'init', '-b', 'main');
    git(subrepo, 'config', 'user.email', 'test@example.com');
    git(subrepo, 'config', 'user.name', 'Test User');
    git(subrepo, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(subrepo, 'file.txt'), 'one\n');
    git(subrepo, 'add', 'file.txt');
    git(subrepo, 'commit', '-m', 'one');
    const first = git(subrepo, 'rev-parse', 'HEAD');
    writeFileSync(join(subrepo, 'file.txt'), 'two\n');
    git(subrepo, 'commit', '-am', 'two');
    const second = git(subrepo, 'rev-parse', 'HEAD');
    git(subrepo, 'reset', '--hard', first);
    git(repoRoot, '-c', 'protocol.file.allow=always', 'submodule', 'add', subrepo, 'sub');
    git(repoRoot, 'commit', '-m', 'add submodule');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const env = { ...process.env, GIT_INDEX_FILE: join(repoRoot, '.git', 'sub-test-index') };
    execFileSync('git', ['read-tree', base], { cwd: repoRoot, env, stdio: 'pipe' });
    execFileSync('git', ['update-index', '--cacheinfo', `160000,${second},sub`], { cwd: repoRoot, env, stdio: 'pipe' });
    const tree = execFileSync('git', ['write-tree'], { cwd: repoRoot, env, encoding: 'utf-8', stdio: 'pipe' }).trim();
    const commit = execFileSync('git', ['commit-tree', tree, '-p', base, '-m', 'bump submodule'], {
      cwd: repoRoot, env, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    git(repoRoot, 'update-ref', `refs/heads/${worker.branch}`, commit);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward("    printf 'keep\\n' > sub/local.txt");

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(repoRoot, 'ls-files', '--stage', '--', 'sub')).toMatch(new RegExp(`^160000 ${first} 0\\tsub$`));
    expect(readFileSync(join(repoRoot, 'sub', 'local.txt'), 'utf8')).toBe('keep\n');
    const blocked = events().find(event => event.type === 'leader_blocked');
    expect(String(blocked?.reason)).not.toContain('Could not restore');
  });
});
