import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

describe('auto-merge publication', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, events, commit, leaderPolicy, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  function configureSigning(...scope: string[]) {
    const { repoRoot } = config;
    const key = join(repoRoot, '.git', 'fixture-key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' });
    writeFileSync(key + '.allowed', `test@example.com ${readFileSync(key + '.pub', 'utf8')}`);
    git(repoRoot, 'config', ...scope, 'gpg.format', 'ssh');
    git(repoRoot, 'config', ...scope, 'user.signingKey', key);
    git(repoRoot, 'config', ...scope, 'gpg.ssh.allowedSignersFile', key + '.allowed');
  }

  it('honors a rejecting leader branch pre-merge hook', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const hook = installGitHook('pre-merge-commit', [
      'target=${OMC_TEAM_MERGE_TARGET_BRANCH:-$(git branch --show-current)}',
      `[ "$target" = "${config.leaderBranch}" ] || exit 0`,
      'touch "$0.called"',
      'check="$(git config --get core.hooksPath)/pre-merge-commit.d/check"',
      'if [ -x "$check" ]; then exec "$check"; fi',
    ].join('\n'), '--file', leaderPolicy());
    mkdirSync(hook + '.d');
    writeFileSync(join(hook + '.d', 'check'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(config.repoRoot, 'fixture-hooks', 'post-merge'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    await handle.pollOnce();
    expect(existsSync(hook + '.called')).toBe(true);
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('publishes when a post-checkout hook only touches a tracked file', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    // The merger checkout runs this hook. A fixed old mtime keeps the index stat data stale even when
    // the touch lands in the same second as the index write; the content is unchanged, so the tree must still be clean.
    installGitHook('post-checkout', 'touch -t 200001010000 README.md');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('merges in a poll and at the drain while a post-checkout hook edits a tracked file', async () => {
    const { repoRoot, leaderBranch } = config;
    const readme = git(repoRoot, 'rev-parse', `${leaderBranch}:README.md`);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    installGitHook('post-checkout', 'printf "hook edit\n" > README.md');

    await handle.pollOnce();
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_conflict' }));
    expect(ancestryStatus(sha)).toBe(0);

    const later = await fixture.commitFile('worker-1', 'later.txt', 'worker');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
    expect(ancestryStatus(later)).toBe(0);
    expect(git(repoRoot, 'rev-parse', `${leaderBranch}:README.md`)).toBe(readme);
  });

  it('lets a pre-merge-commit hook update repository config and read it back', async () => {
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    installGitHook('pre-merge-commit', [
      'git config --local user.name "Hook User"',
      '[ "$(git config --local user.name)" = "Hook User" ]',
    ].join('\n'));

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'config', 'user.name')).toBe('Hook User');
  });

  it('smudges both initial and refreshed merger files before merge validation', async () => {
    const { repoRoot } = config;
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.case.clean', 'tr a-z A-Z');
    git(repoRoot, 'config', '--file', policy, 'filter.case.smudge', 'tr A-Z a-z');
    commit(repoRoot, '.gitattributes', '*.case filter=case\n');
    commit(repoRoot, 'initial.case', 'safe lower\n');
    const handle = await start();
    await handle.registerWorker('worker-1');
    commit(repoRoot, 'refreshed.case', 'safe lower\n');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    installGitHook('pre-merge-commit', [
      'grep -qx "safe lower" initial.case || exit 1',
      'grep -qx "safe lower" refreshed.case || exit 1',
    ].join('\n'));

    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('renormalizes CRLF worker edits with the leader branch autocrlf policy', async () => {
    const { repoRoot } = config;
    git(repoRoot, 'config', 'core.autocrlf', 'false');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'core.autocrlf', 'input');
    git(repoRoot, 'config', '--file', policy, 'merge.renormalize', 'true');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const base = readFileSync(join(repoRoot, 'README.md'), 'utf8');
    await fixture.commitFile('worker-1', 'README.md', (base + 'worker\n').replaceAll('\n', '\r\n'));
    commit(repoRoot, 'README.md', 'leader\n' + base);

    await handle.pollOnce();
    expect(git(repoRoot, 'show', 'HEAD:README.md')).toBe('leader\n' + base + 'worker');
  });

  it('renormalizes worker content using the leader branch clean filter', async () => {
    const { repoRoot } = config;
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'merge.renormalize', 'true');
    git(repoRoot, 'config', '--file', policy, 'filter.normalize.clean', 'sed s/old/new/g');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const base = readFileSync(join(repoRoot, 'README.md'), 'utf8');
    await fixture.commitFile('worker-1', 'README.md', base + 'old worker\n');
    commit(repoRoot, '.gitattributes', 'README.md filter=normalize\n');
    commit(repoRoot, 'README.md', 'leader\n' + base);

    await handle.pollOnce();
    expect(git(repoRoot, 'show', 'HEAD:README.md')).toBe('leader\n' + base + 'new worker');
  });

  it('preserves repository config changed by a ref-only post-merge hook', async () => {
    const { repoRoot, leaderBranch } = config;
    commit(repoRoot, 'counter.txt', '0\n');
    configureSigning();
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    installGitHook('post-merge', [
      'echo 1 > counter.txt',
      'git add counter.txt',
      'git config --local commit.gpgsign true',
      'git commit -m "hook signed counter"',
    ].join('\n'));

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'log', '-1', '--format=%s', `refs/heads/${leaderBranch}`)).toBe('hook signed counter');
    expect(git(repoRoot, 'log', '-1', '--format=%G?', `refs/heads/${leaderBranch}`)).toBe('G');
  });

  it('signs detached candidates using the leader branch signing configuration', async () => {
    const { repoRoot } = config;
    const policy = leaderPolicy();
    configureSigning('--file', policy);
    git(repoRoot, 'config', '--file', policy, 'commit.gpgSign', 'true');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'log', '-1', '--format=%G?')).toBe('G');
  });

  it.each(['--allow-empty', '--amend'])('fans out the leader tip after a post-merge hook runs commit %s', async flag => {
    const { repoRoot } = config;
    const [worker, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(worker.name);
    await handle.registerWorker(receiver.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    installGitHook('post-merge', `git symbolic-ref -q HEAD && git commit ${flag} -m follow-up`);

    await handle.pollOnce();
    expect(git(repoRoot, 'log', '-1', '--format=%s')).toBe('follow-up');
    expect(ancestryStatus(sha)).toBe(0);
    expect(fixture.getBranchSha(receiver.branch)).toBe(git(repoRoot, 'rev-parse', 'HEAD'));
  });

  it.each([false, true])('resumes fan-out after restoring the checkout (restart: %s)', async restart => {
    const { repoRoot, leaderBranch } = config;
    const [worker, receiver] = fixture.workers;
    config.instanceId = 'same-team';
    config.serviceGeneration = 1;
    config.serviceAttemptId = 'launch';
    let handle = await start();
    await handle.registerWorker(worker.name);
    await handle.registerWorker(receiver.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    if (restart) await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver');
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'branch', '--show-current')).toBe('parked');
    expect(ancestryStatus(sha, receiver.branch)).toBe(1);
    rmSync(hook);
    if (restart) {
      await drain(handle);
      config.serviceGeneration = 2;
      config.serviceAttemptId = 'recovery';
      handle = await start();
      await handle.registerWorker(receiver.name);
      await handle.registerWorker(worker.name);
    }
    await handle.pollOnce();
    expect(ancestryStatus(sha, receiver.branch)).toBe(1);
    expect(events().filter(event => event.type === 'rebase_succeeded' && event.worker === receiver.name)).toHaveLength(0);
    const saved = JSON.parse(readFileSync(join(repoRoot, '.omc', 'state', 'team', fixture.teamName, 'auto-merge-state.json'), 'utf8'));
    expect(saved.pendingFanOut.workers[worker.name].checkoutRequired).toBe(true);
    git(repoRoot, 'checkout', leaderBranch);
    if (!restart) {
      writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits');
      const next = await fixture.commitFile(worker.name, 'next.txt', 'next');
      await handle.pollOnce();
      expect(ancestryStatus(next)).toBe(0);
      git(receiver.worktreePath, 'restore', 'README.md');
    }
    await handle.pollOnce();
    await handle.pollOnce();
    expect(ancestryStatus(sha, receiver.branch)).toBe(0);
    if (restart) expect(git(repoRoot, 'show', 'HEAD:receiver.txt')).toBe('receiver');
    expect(events().filter(event => event.type === 'rebase_succeeded' && event.worker === receiver.name)).toHaveLength(1);
  });

  it('resumes pending fan-out when the leader is restored in another worktree', async () => {
    const { repoRoot, leaderBranch } = config;
    const [worker, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(worker.name);
    await handle.registerWorker(receiver.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    const hook = installGitHook('post-merge', 'git symbolic-ref -q HEAD && git checkout -b parked');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'branch', '--show-current')).toBe('parked');
    expect(ancestryStatus(sha, receiver.branch)).toBe(1);
    rmSync(hook);

    const leaderWt = join(repoRoot, '..', 'leader-wt');
    git(repoRoot, 'worktree', 'add', '-q', '--force', leaderWt, leaderBranch);
    const next = await fixture.commitFile(worker.name, 'next.txt', 'next');

    await handle.pollOnce();
    await handle.pollOnce();
    expect(ancestryStatus(sha, receiver.branch)).toBe(0);
    expect(ancestryStatus(next)).toBe(0);
    expect(events().filter(event => event.type === 'rebase_succeeded' && event.worker === receiver.name).length).toBeGreaterThanOrEqual(1);
  });

  it('retires a receiver from an older pending fan-out after a newer publication rebases it', async () => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    config.instanceId = 'same-team';
    config.serviceGeneration = 1;
    config.serviceAttemptId = 'launch';
    const handle = await start();
    await handle.registerWorker(sender.name);
    await handle.registerWorker(receiver.name);
    writeFileSync(join(receiver.worktreePath, 'README.md'), 'local edits');
    await fixture.commitFile(sender.name, 'first.txt', 'first\n');
    const parked = join(repoRoot, 'fixture-hooks', 'parked-once');
    installGitHook('post-merge', [
      `if [ ! -f "${parked}" ]; then`,
      `  touch "${parked}"`,
      '  git symbolic-ref -q HEAD && git checkout -b parked',
      'else',
      `  git -C "${receiver.worktreePath}" checkout -- README.md`,
      'fi',
    ].join('\n'));

    await handle.pollOnce();
    const original = fixture.getBranchSha(leaderBranch);
    expect(git(repoRoot, 'branch', '--show-current')).toBe('parked');
    git(repoRoot, 'checkout', leaderBranch);
    commit(repoRoot, 'discarded.txt', 'leader only\n');
    await fixture.commitFile(sender.name, 'second.txt', 'second\n');
    await handle.pollOnce();
    const newer = fixture.getBranchSha(leaderBranch);
    expect(fixture.getBranchSha(receiver.branch)).toBe(newer);

    git(repoRoot, 'reset', '--hard', original);
    expect(existsSync(join(repoRoot, 'discarded.txt'))).toBe(false);
    rmSync(join(repoRoot, 'fixture-hooks', 'post-merge'), { force: true });
    config.serviceGeneration = 2;
    config.serviceAttemptId = 'recovery';
    const restarted = await start();
    await handle.drainAndStop();
    await restarted.registerWorker(receiver.name);
    await restarted.registerWorker(sender.name);
    await restarted.pollOnce();
    await restarted.pollOnce();
    expect(fixture.getBranchSha(leaderBranch)).toBe(original);
    expect(existsSync(join(repoRoot, 'discarded.txt'))).toBe(false);
  });

  it('rejects a post-merge reset that keeps only the worker history', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const leader = commit(config.repoRoot, 'leader.txt', 'leader');
    installGitHook('post-merge', `git symbolic-ref -q HEAD && git reset --hard ${sha}`);

    await handle.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(sha);
    expect(ancestryStatus(leader)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('publishes a real merge when the leader branch has --squash in its merge options', async () => {
    const { repoRoot, leaderBranch } = config;
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, '--squash');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'rev-list', '--parents', '-n', '1', leaderBranch).split(' ')).toHaveLength(3);
  });

  it('rejects an unsigned worker under leader branch verification even when merge commits are signed', async () => {
    const { repoRoot, leaderBranch } = config;
    configureSigning();
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, '--verify-signatures');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    git(repoRoot, 'config', 'commit.gpgSign', 'true');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('publishes a manually signed worker without requiring a signed merge commit', async () => {
    const { repoRoot } = config;
    configureSigning();
    git(repoRoot, 'config', 'merge.verifySignatures', 'true');
    const worker = fixture.workers[0];
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'result.txt', 'worker');
    git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
    const sha = fixture.getBranchSha(worker.branch);

    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'result.txt'), 'utf8')).toBe('worker');
  });

  it('notifies once per blocker and runs post-merge once on the leader after recovery', async () => {
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'README.md', 'worker\n');
    const hook = installGitHook('post-merge', 'pwd >> "$0.calls"');
    const inbox = () => readFileSync(join(repoRoot, '.omc', 'state', 'team', config.teamName, 'leader', 'inbox.md'), 'utf8');
    writeFileSync(join(repoRoot, 'README.md'), 'local');
    await handle.pollOnce();
    await handle.pollOnce();
    expect.soft(existsSync(hook + '.calls')).toBe(false);
    expect.soft(events().filter(event => event.type === 'publication_blocked')).toHaveLength(1);
    expect.soft(inbox().match(/commit.*tracked changes/gi)).toHaveLength(1);

    git(repoRoot, 'restore', 'README.md');
    const marker = join(repoRoot, '.git', 'CHERRY_PICK_HEAD');
    writeFileSync(marker, sha + '\n');
    await handle.pollOnce();
    expect.soft(inbox()).toContain('CHERRY_PICK_HEAD');
    rmSync(marker);
    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(hook + '.calls', 'utf8')).toBe(repoRoot + '\n');
  });

  it.each(['existing', 'late', 'late with edit'])('protects the leader on ref lock failure (%s)', async mode => {
    const { repoRoot, leaderBranch } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'README.md', 'worker\n');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const path = join(repoRoot, 'README.md');
    const original = readFileSync(path, 'utf8');
    const lock = join(repoRoot, '.git', 'refs', 'heads', leaderBranch + '.lock');
    if (mode === 'existing') {
      writeFileSync(lock, '');
    } else {
      installGitHook('post-index-change', [
        `[ "$(git branch --show-current)" = "${leaderBranch}" ] || exit 0`,
        'grep -qx worker README.md || exit 0',
        `touch "${lock}"`,
        mode === 'late with edit' ? 'echo local > README.md' : '',
      ].join('\n'));
    }

    await handle.pollOnce();
    expect(existsSync(lock)).toBe(true);
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(readFileSync(path, 'utf8')).toBe(mode === 'existing'
      ? original
      : mode === 'late with edit' ? 'local\n' : 'worker\n');
    // Newer Git also runs this hook for `write-tree`, which would create the lock again.
    rmSync(join(repoRoot, 'fixture-hooks', 'post-index-change'), { force: true });
    rmSync(lock);
    if (mode === 'late with edit') return;
    expect(git(repoRoot, 'write-tree')).toBe(git(repoRoot, 'rev-parse',
      mode === 'late' ? `${sha}^{tree}` : 'HEAD^{tree}'));
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.each(['staged', 'untracked'])(
    'preserves %s leader work and retries the same commit', async blocker => {
      const { repoRoot } = config;
      const handle = await start();
      await handle.registerWorker('worker-1');
      await fixture.commitFile('worker-1', 'result.txt', 'worker');
      const sha = blocker === 'staged'
        ? await fixture.commitFile('worker-1', 'README.md', 'worker readme\n')
        : fixture.getBranchSha(fixture.workers[0].branch);
      const base = git(repoRoot, 'rev-parse', 'HEAD');
      const path = blocker === 'untracked' ? 'result.txt' : 'README.md';
      writeFileSync(join(repoRoot, path), 'local');
      if (blocker === 'staged') git(repoRoot, 'add', path);
      const index = git(repoRoot, 'write-tree');

      await handle.pollOnce();
      expect(events()).toContainEqual(expect.objectContaining({ type: 'publication_blocked' }));
      expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
      expect(git(repoRoot, 'write-tree')).toBe(index);
      expect(readFileSync(join(repoRoot, path), 'utf8')).toBe('local');
      if (blocker === 'untracked') rmSync(join(repoRoot, path));
      else git(repoRoot, 'restore', '--source=HEAD', '--staged', '--worktree', path);

      await handle.pollOnce();
      expect(ancestryStatus(sha)).toBe(0);
      expect(readFileSync(join(repoRoot, 'result.txt'), 'utf8')).toBe('worker');
    },
  );

  it.each(['switch', 'advance', 'worker'])('refuses a stale candidate after a %s during merge', async change => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const handle = await start();
    await handle.registerWorker(worker.name);
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    vi.stubEnv('OMC_TEST_LEADER', repoRoot);
    const hook = installGitHook('pre-merge-commit', [
      'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
      'cd "$OMC_TEST_LEADER"',
      change === 'switch' ? 'git checkout -b other' :
        change === 'advance' ? 'git commit --allow-empty -m concurrent' :
          'git update-ref refs/heads/' + worker.branch + ' ' + base,
    ].join('\n'));

    await handle.pollOnce();
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    const inbox = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'leader', 'inbox.md');
    expect(readFileSync(inbox, 'utf8').includes('Auto-merge blocked')).toBe(change === 'switch');
    expect(events()).toContainEqual(expect.objectContaining({ type: 'publication_blocked' }));
    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'branch', '--show-current')).toBe(change === 'switch' ? 'other' : leaderBranch);
    const current = git(repoRoot, 'rev-parse', 'HEAD');
    if (change === 'advance') expect(git(repoRoot, 'log', '-1', '--format=%s')).toBe('concurrent');
    else expect(current).toBe(base);
    rmSync(hook);
    if (change === 'switch') git(repoRoot, 'checkout', leaderBranch);
    if (change === 'worker') {
      expect(fixture.getBranchSha(worker.branch)).toBe(base);
      git(repoRoot, 'update-ref', 'refs/heads/' + worker.branch, sha);
    }

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'rev-parse', 'HEAD^')).toBe(current);
  });

  it('preserves an ignored file recreated by a hook after a failed fast-forward', async () => {
    const { repoRoot, leaderBranch } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const worker = fixture.workers[0];
    git(worker.worktreePath, 'rm', '--', 'README.md');
    git(worker.worktreePath, 'commit', '-m', 'delete readme');
    commit(repoRoot, '.gitignore', 'README.md\n');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const marker = join(repoRoot, '.git', 'ignored-recreated');
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    installGitHook('post-index-change', [
      `[ "$(git branch --show-current)" = "${leaderBranch}" ] || exit 0`,
      `[ -f "${marker}" ] && exit 0`,
      `touch "${marker}"`,
      `printf 'hook recreated\\n' > README.md`,
      `: > "${lock}"`,
    ].join('\n'));

    await handle.pollOnce();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'publication_blocked' }));
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('hook recreated\n');
    rmSync(lock);
  });

  it('preserves an ignored ancestor recreated by a hook after a failed fast-forward', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, 'generated'), { recursive: true });
    commit(repoRoot, 'generated/old.txt', 'old\n');
    commit(repoRoot, '.gitignore', 'generated\n');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(worker.worktreePath, 'rm', '--', 'generated/old.txt');
    git(worker.worktreePath, 'commit', '-m', 'delete generated');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const marker = join(repoRoot, '.git', 'ignored-ancestor-recreated');
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    installGitHook('post-index-change', [
      `[ "$(git branch --show-current)" = "${leaderBranch}" ] || exit 0`,
      `[ -f "${marker}" ] && exit 0`,
      `touch "${marker}"`,
      'rm -rf generated',
      `printf 'hook recreated\\n' > generated`,
      `: > "${lock}"`,
    ].join('\n'));

    await handle.pollOnce();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'publication_blocked' }));
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(readFileSync(join(repoRoot, 'generated'), 'utf8')).toBe('hook recreated\n');
    rmSync(lock);
  });

  it('does not republish a leader reset by a filter during publication status', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    commit(repoRoot, '.gitattributes', 'README.md filter=reset\n');
    commit(repoRoot, 'leader.txt', 'leader\n');
    const marker = join(repoRoot, '.git', 'status-filter-reset');
    const filter = join(repoRoot, '.git', 'reset-filter.sh');
    writeFileSync(filter, [
      '#!/bin/sh',
      `if [ "$PWD" = ${JSON.stringify(repoRoot)} ] && [ ! -e ${JSON.stringify(marker)} ]; then`,
      `  : > ${JSON.stringify(marker)}`,
      `  git -C ${JSON.stringify(repoRoot)} reset --hard ${base} >/dev/null 2>&1`,
      'fi',
      'cat',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', 'filter.reset.clean', filter);
    git(repoRoot, 'config', 'filter.reset.smudge', 'cat');
    git(repoRoot, 'config', 'filter.reset.required', 'true');
    writeFileSync(join(repoRoot, 'README.md'), '# test repo\n');

    await handle.pollOnce();

    expect(existsSync(marker)).toBe(true);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it('does not publish a worker reset by a filter during publication status', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const workerBase = git(worker.worktreePath, 'rev-parse', 'HEAD');
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    commit(repoRoot, '.gitattributes', 'README.md filter=reset\n');
    commit(repoRoot, 'leader.txt', 'leader\n');
    const leaderBefore = fixture.getBranchSha(leaderBranch);
    const marker = join(repoRoot, '.git', 'status-filter-worker-reset');
    const filter = join(repoRoot, '.git', 'reset-worker-filter.sh');
    writeFileSync(filter, [
      '#!/bin/sh',
      `if [ "$PWD" = ${JSON.stringify(repoRoot)} ] && [ ! -e ${JSON.stringify(marker)} ]; then`,
      `  : > ${JSON.stringify(marker)}`,
      `  git -C ${JSON.stringify(worker.worktreePath)} reset --hard ${workerBase} >/dev/null 2>&1`,
      'fi',
      'cat',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', 'filter.reset.clean', filter);
    git(repoRoot, 'config', 'filter.reset.smudge', 'cat');
    git(repoRoot, 'config', 'filter.reset.required', 'true');
    writeFileSync(join(repoRoot, 'README.md'), '# test repo\n');

    await handle.pollOnce();

    expect(existsSync(marker)).toBe(true);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(fixture.getBranchSha(leaderBranch)).toBe(leaderBefore);
    expect(fixture.getBranchSha(worker.branch)).toBe(workerBase);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it('does not publish a worker reset by the post-merge hook before ref-only publication', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    git(repoRoot, 'checkout', '--detach');
    const base = fixture.getBranchSha(leaderBranch);
    const workerBase = git(worker.worktreePath, 'rev-parse', 'HEAD');
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    installGitHook('post-merge', [
      'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX',
      `git -C ${JSON.stringify(worker.worktreePath)} reset --hard ${workerBase} >/dev/null 2>&1`,
    ].join('\n'));

    await handle.pollOnce();

    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'result.txt'))).toBe(false);
    expect(fixture.getBranchSha(worker.branch)).toBe(workerBase);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it('reads merge configuration in the target leader context when repoRoot is on another branch', async () => {
    const { repoRoot, leaderBranch } = config;
    const policy = join(repoRoot, '.git', 'parked-policy');
    git(repoRoot, 'config', 'includeIf.onbranch:parked.path', policy);
    git(repoRoot, 'config', '--file', policy, 'merge.renormalize', 'true');
    git(repoRoot, 'config', '--file', policy, 'filter.normalize.clean', 'sed s/old/new/g');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const base = readFileSync(join(repoRoot, 'README.md'), 'utf8');
    await fixture.commitFile('worker-1', 'README.md', base + 'old worker\n');
    commit(repoRoot, '.gitattributes', 'README.md filter=normalize\n');
    commit(repoRoot, 'README.md', 'leader\n' + base);
    git(repoRoot, 'checkout', '-b', 'parked');

    await handle.pollOnce();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:README.md`)).toBe('leader\n' + base + 'old worker');
  });
});
