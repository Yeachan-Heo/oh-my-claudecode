import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { git, useMergeFixture, withFailingGit } from './helpers/merge-fixture.js';

function hasSshKeygen(): boolean {
  const probe = spawnSync('ssh-keygen', ['-Y'], { encoding: 'utf-8' });
  if (probe.error) return false;
  const output = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
  return /(?:^|\s)sign(?:\s|$)/.test(output) && /(?:^|\s)verify(?:\s|$)/.test(output);
}

const sshSigningAvailable = hasSshKeygen();

describe('auto-merge leader path settings', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, leaderPolicy, commit, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  function createKey(repoRoot: string, name: string): { key: string; pub: string } {
    const key = join(repoRoot, '.git', name);
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' });
    return { key, pub: readFileSync(key + '.pub', 'utf-8').trim() };
  }

  function configureSshFormat(repoRoot: string, key: string): void {
    git(repoRoot, 'config', 'gpg.format', 'ssh');
    git(repoRoot, 'config', 'user.signingKey', key);
  }

  function configureLeaderVerification(repoRoot: string, settings: Record<string, string>): void {
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'merge.verifySignatures', 'true');
    for (const [name, value] of Object.entries(settings)) {
      git(repoRoot, 'config', '--file', policy, name, value);
    }
  }

  async function commitSignedWorker(workerName: string, workerWorktreePath: string, branch: string, file: string, content: string): Promise<string> {
    await fixture.commitFile(workerName, file, content);
    git(workerWorktreePath, 'commit', '--amend', '--no-edit', '-S');
    return fixture.getBranchSha(branch);
  }

  it.skipIf(!sshSigningAvailable)(
    'publishes an SSH-signed worker when allowedSignersFile is .git-relative in a branch-conditioned include',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      const { key, pub } = createKey(repoRoot, 'worker-key');
      configureSshFormat(repoRoot, key);
      writeFileSync(join(repoRoot, '.git', 'allowed_signers'), `test@example.com ${pub}\n`);
      configureLeaderVerification(repoRoot, {
        'gpg.ssh.allowedSignersFile': '.git/allowed_signers',
      });
      const handle = await start();
      await handle.registerWorker(worker.name);
      const sha = await commitSignedWorker(worker.name, worker.worktreePath, worker.branch, 'result.txt', 'worker\n');

      await handle.pollOnce();

      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(ancestryStatus(sha)).toBe(0);
      expect(readFileSync(join(repoRoot, 'result.txt'), 'utf-8')).toBe('worker\n');
    },
  );

  it.skipIf(!sshSigningAvailable)(
    'keeps an untrusted signer unmerged with a .git-relative allowedSignersFile',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      const { key } = createKey(repoRoot, 'worker-key');
      const other = createKey(repoRoot, 'other-key');
      configureSshFormat(repoRoot, key);
      writeFileSync(join(repoRoot, '.git', 'allowed_signers'), `test@example.com ${other.pub}\n`);
      configureLeaderVerification(repoRoot, {
        'gpg.ssh.allowedSignersFile': '.git/allowed_signers',
      });
      const base = fixture.getBranchSha(config.leaderBranch);
      const handle = await start();
      await handle.registerWorker(worker.name);
      const sha = await commitSignedWorker(worker.name, worker.worktreePath, worker.branch, 'result.txt', 'worker\n');

      await handle.pollOnce();

      expect(ancestryStatus(sha)).toBe(1);
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
      expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    },
  );

  it.skipIf(!sshSigningAvailable)(
    'publishes an SSH-signed worker when the .git-relative allowedSignersFile contains a space',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      const { key, pub } = createKey(repoRoot, 'worker-key');
      configureSshFormat(repoRoot, key);
      writeFileSync(join(repoRoot, '.git', 'allowed signers'), `test@example.com ${pub}\n`);
      configureLeaderVerification(repoRoot, {
        'gpg.ssh.allowedSignersFile': '.git/allowed signers',
      });
      const handle = await start();
      await handle.registerWorker(worker.name);
      const sha = await commitSignedWorker(worker.name, worker.worktreePath, worker.branch, 'result.txt', 'worker\n');

      await handle.pollOnce();

      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(ancestryStatus(sha)).toBe(0);
    },
  );

  it.skipIf(!sshSigningAvailable)(
    'still expands a ~/ allowedSignersFile in the merger',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      const { key, pub } = createKey(repoRoot, 'worker-key');
      configureSshFormat(repoRoot, key);
      const home = join(repoRoot, '..', 'home');
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'allowed_signers'), `test@example.com ${pub}\n`);
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      configureLeaderVerification(repoRoot, {
        'gpg.ssh.allowedSignersFile': '~/allowed_signers',
      });
      const handle = await start();
      await handle.registerWorker(worker.name);
      const sha = await commitSignedWorker(worker.name, worker.worktreePath, worker.branch, 'result.txt', 'worker\n');

      await handle.pollOnce();

      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(ancestryStatus(sha)).toBe(0);
    },
  );

  it.skipIf(!sshSigningAvailable)(
    'keeps a worker unmerged when a .git-relative revocationFile revokes the signer',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      const { key, pub } = createKey(repoRoot, 'worker-key');
      configureSshFormat(repoRoot, key);
      writeFileSync(join(repoRoot, '.git', 'allowed_signers'), `test@example.com ${pub}\n`);
      writeFileSync(join(repoRoot, '.git', 'revoked_signers'), `${pub}\n`);
      configureLeaderVerification(repoRoot, {
        'gpg.ssh.allowedSignersFile': join(repoRoot, '.git', 'allowed_signers'),
        'gpg.ssh.revocationFile': '.git/revoked_signers',
      });
      const base = fixture.getBranchSha(config.leaderBranch);
      const handle = await start();
      await handle.registerWorker(worker.name);
      const sha = await commitSignedWorker(worker.name, worker.worktreePath, worker.branch, 'result.txt', 'worker\n');

      await handle.pollOnce();

      expect(ancestryStatus(sha)).toBe(1);
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
      expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    },
  );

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

  it.skipIf(!sshSigningAvailable || process.platform === 'win32')(
    'executes a .git-relative gpg.ssh.program in the merger',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      const { key, pub } = createKey(repoRoot, 'worker-key');
      configureSshFormat(repoRoot, key);
      writeFileSync(join(repoRoot, '.git', 'allowed_signers'), `test@example.com ${pub}\n`);
      const marker = join(repoRoot, '..', 'keygen-calls');
      const wrapper = join(repoRoot, '.git', 'ssh-keygen-wrapper');
      writeFileSync(wrapper, [
        '#!/bin/sh',
        `echo call >> ${JSON.stringify(marker)}`,
        'exec ssh-keygen "$@"',
        '',
      ].join('\n'), { mode: 0o755 });
      configureLeaderVerification(repoRoot, {
        'gpg.ssh.allowedSignersFile': '.git/allowed_signers',
        'gpg.ssh.program': '.git/ssh-keygen-wrapper',
      });
      const handle = await start();
      await handle.registerWorker(worker.name);
      const sha = await commitSignedWorker(worker.name, worker.worktreePath, worker.branch, 'result.txt', 'worker\n');

      await handle.pollOnce();

      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(ancestryStatus(sha)).toBe(0);
      expect(readFileSync(marker, 'utf-8')).toContain('call');
    },
  );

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

    await withFailingGit(repoRoot, '--literal-pathspecs ls-tree', async () => {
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

  it.skipIf(!sshSigningAvailable)(
    'keeps an unmerged worker that adds its own key to a tracked relative allowedSignersFile',
    async () => {
      const { repoRoot, leaderBranch } = config;
      const worker = fixture.workers[0];
      const { key, pub } = createKey(repoRoot, 'worker-key');
      const other = createKey(repoRoot, 'other-key');
      commit(repoRoot, 'allowed_signers', `test@example.com ${other.pub}\n`);
      const base = git(repoRoot, 'rev-parse', 'HEAD');
      git(worker.worktreePath, 'reset', '--hard', base);
      configureSshFormat(repoRoot, key);
      git(repoRoot, 'config', '--file', leaderPolicy(), 'gpg.ssh.allowedSignersFile', 'allowed_signers');
      git(repoRoot, 'config', '--file', leaderPolicy(), 'merge.verifySignatures', 'true');
      const handle = await start();
      await handle.registerWorker(worker.name, base);
      await fixture.commitFile(worker.name, 'allowed_signers', `test@example.com ${other.pub}\ntest@example.com ${pub}\n`);
      git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
      const sha = fixture.getBranchSha(worker.branch);

      await handle.pollOnce();

      expect(ancestryStatus(sha)).toBe(1);
      expect(fixture.getBranchSha(leaderBranch)).toBe(base);
      expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict' }));
    },
  );

  it.skipIf(!sshSigningAvailable)(
    'publishes an SSH-signed worker trusted only by an uncommitted relative allowedSignersFile in the leader checkout',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      const { key, pub } = createKey(repoRoot, 'worker-key');
      const other = createKey(repoRoot, 'other-key');
      commit(repoRoot, 'allowed_signers', `test@example.com ${other.pub}\n`);
      const base = git(repoRoot, 'rev-parse', 'HEAD');
      git(worker.worktreePath, 'reset', '--hard', base);
      configureSshFormat(repoRoot, key);
      configureLeaderVerification(repoRoot, {
        'gpg.ssh.allowedSignersFile': 'allowed_signers',
      });
      writeFileSync(join(repoRoot, 'allowed_signers'), `test@example.com ${pub}\n`);
      const handle = await start();
      await handle.registerWorker(worker.name, base);
      const sha = await commitSignedWorker(worker.name, worker.worktreePath, worker.branch, 'result.txt', 'worker\n');

      await handle.pollOnce();

      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(ancestryStatus(sha)).toBe(0);
      expect(readFileSync(join(repoRoot, 'result.txt'), 'utf-8')).toBe('worker\n');
      expect(readFileSync(join(repoRoot, 'allowed_signers'), 'utf-8')).toBe(`test@example.com ${pub}\n`);
      expect(git(repoRoot, 'diff', '--name-only')).toBe('allowed_signers');
    },
  );

  it('replays a branch-conditioned required clean filter that names a .git-private executable', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const cleanMarker = join(repoRoot, '..', 'clean-filter-ran');
    const smudgeMarker = join(repoRoot, '..', 'smudge-filter-ran');
    writeFileSync(join(repoRoot, '.git', 'clean-filter'), [
      '#!/bin/sh',
      `printf 'ran\\n' >> ${JSON.stringify(cleanMarker)}`,
      'cat',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.git', 'smudge-filter'), [
      '#!/bin/sh',
      `printf 'ran\\n' >> ${JSON.stringify(smudgeMarker)}`,
      'cat',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=strip\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.strip.clean', '.git/clean-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.strip.smudge', '.git/smudge-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.strip.required', 'true');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(existsSync(cleanMarker) && readFileSync(cleanMarker, 'utf-8')).toContain('ran');
    expect(existsSync(smudgeMarker) && readFileSync(smudgeMarker, 'utf-8')).toContain('ran');
  });

  it('preserves a literal data argument in a filter command while translating the executable', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=literal\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.literal.clean', "grep -v '^.git/local$'");
    git(repoRoot, 'config', '--file', policy, 'filter.literal.smudge', "cat; printf '%s\\n' .git/local");
    git(repoRoot, 'config', '--file', policy, 'filter.literal.required', 'true');
    // Native Git in the leader checkout accepts the literal filter output as a clean file.
    git(repoRoot, 'checkout', '--force', '--', 'data.txt');
    expect(spawnSync('git', ['diff', '--quiet', 'HEAD', '--', 'data.txt'], { cwd: repoRoot, stdio: 'pipe' }).status).toBe(0);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:worker.txt`)).toBe('worker');
  });

  it('translates a shell script operand but preserves a quoted literal argument in filters', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '.git', 'smudge-script'), 'cat\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=literal\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.literal.clean', "grep -v '^.git/local$'");
    git(repoRoot, 'config', '--file', policy, 'filter.literal.smudge', "sh .git/smudge-script; printf '%s\\n' '.git/local'");
    git(repoRoot, 'config', '--file', policy, 'filter.literal.required', 'true');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:worker.txt`)).toBe('worker');
  });

  it('preserves a literal argument in a merge driver while translating its executable', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const argsFile = join(repoRoot, '..', 'merge-driver-args');
    writeFileSync(join(repoRoot, '.git', 'merge-driver'), [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > ${JSON.stringify(argsFile)}`,
      'cat "$3" > "$2"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), 'conflict.txt merge=leader\n');
    writeFileSync(join(repoRoot, 'conflict.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'conflict.txt');
    git(repoRoot, 'commit', '-m', 'base conflict');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'merge.leader.driver', '.git/merge-driver %O %A %B %L %P .git/local');
    writeFileSync(join(repoRoot, 'conflict.txt'), 'leader\n');
    git(repoRoot, 'add', 'conflict.txt');
    git(repoRoot, 'commit', '-m', 'leader change');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'conflict.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(argsFile, 'utf-8').split('\n').slice(-2)[0]).toBe('.git/local');
  });

  it('replays a branch-conditioned merge driver that names a .git-private executable', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const marker = join(repoRoot, '..', 'merge-driver-ran');
    writeFileSync(join(repoRoot, '.git', 'merge-driver'), [
      '#!/bin/sh',
      `printf 'ran\\n' >> ${JSON.stringify(marker)}`,
      'cat "$3" > "$2"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), 'conflict.txt merge=leader\n');
    writeFileSync(join(repoRoot, 'conflict.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'conflict.txt');
    git(repoRoot, 'commit', '-m', 'base conflict');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'merge.leader.driver', '.git/merge-driver %O %A %B %L %P');
    writeFileSync(join(repoRoot, 'conflict.txt'), 'leader\n');
    git(repoRoot, 'add', 'conflict.txt');
    git(repoRoot, 'commit', '-m', 'leader change');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'conflict.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(existsSync(marker) && readFileSync(marker, 'utf-8')).toContain('ran');
    expect(readFileSync(join(repoRoot, 'conflict.txt'), 'utf-8')).toBe('worker\n');
  });

  it.skipIf(!sshSigningAvailable)(
    'signs the merge commit with a .git-relative user.signingKey from the leader include',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      const { key, pub } = createKey(repoRoot, 'worker-key');
      configureSshFormat(repoRoot, key);
      writeFileSync(join(repoRoot, '.git', 'allowed_signers'), `test@example.com ${pub}\n`);
      const policy = leaderPolicy();
      git(repoRoot, 'config', '--file', policy, 'merge.verifySignatures', 'true');
      git(repoRoot, 'config', '--file', policy, 'commit.gpgSign', 'true');
      git(repoRoot, 'config', '--file', policy, 'gpg.ssh.allowedSignersFile', '.git/allowed_signers');
      git(repoRoot, 'config', '--file', policy, 'user.signingKey', '.git/worker-key');
      const handle = await start();
      await handle.registerWorker(worker.name);
      const sha = await commitSignedWorker(worker.name, worker.worktreePath, worker.branch, 'result.txt', 'worker\n');

      await handle.pollOnce();

      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(ancestryStatus(sha)).toBe(0);
    },
  );

  it.skipIf(!sshSigningAvailable).each([
    '-S.git/merge-key',
    '--gpg-sign=.git/merge-key',
    '--gpg=.git/merge-key',
    '--no-edit "--gpg-sign=.git/merge key"',
  ])('signs the merge commit with the leader key file of the merge option %s', async (mergeOptions) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    createKey(repoRoot, mergeOptions.includes('merge key') ? 'merge key' : 'merge-key');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'gpg.format', 'ssh');
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, mergeOptions);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'cat-file', 'commit', 'HEAD')).toContain('BEGIN SSH SIGNATURE');
  });

  it.skipIf(!sshSigningAvailable)(
    'runs a relative gpg.ssh.defaultKeyCommand from the leader checkout with unchanged arguments',
    async () => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      const { pub } = createKey(repoRoot, 'default-key-seed');
      const marker = join(repoRoot, '..', 'default-key-ran');
      const argsFile = join(repoRoot, '..', 'default-key-args');
      writeFileSync(join(repoRoot, '.git', 'default-key'), [
        '#!/bin/sh',
        `printf '%s\\n' "$@" > ${JSON.stringify(argsFile)}`,
        `printf 'ran\\n' > ${JSON.stringify(marker)}`,
        `printf '%s\\n' ${JSON.stringify('key::' + pub)}`,
        '',
      ].join('\n'), { mode: 0o755 });
      const signer = join(repoRoot, '..', 'fake-ssh-signer');
      writeFileSync(signer, [
        '#!/bin/sh',
        'for last in "$@"; do :; done',
        `printf 'fake signature\\n' > "$last.sig"`,
        'exit 0',
        '',
      ].join('\n'), { mode: 0o755 });
      const policy = leaderPolicy();
      git(repoRoot, 'config', '--file', policy, 'gpg.format', 'ssh');
      git(repoRoot, 'config', '--file', policy, 'commit.gpgSign', 'true');
      git(repoRoot, 'config', '--file', policy, 'gpg.ssh.defaultKeyCommand', '.git/default-key --flag "two words"');
      git(repoRoot, 'config', '--file', policy, 'gpg.ssh.program', signer);
      const handle = await start();
      await handle.registerWorker(worker.name);
      const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

      await handle.pollOnce();

      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(ancestryStatus(sha)).toBe(0);
      expect(readFileSync(marker, 'utf-8')).toBe('ran\n');
      expect(readFileSync(argsFile, 'utf-8')).toBe('--flag\ntwo words\n');
    },
  );

  it.each([
    ['-F', '.git/merge-message'],
    ['-F.git/merge-message', ''],
    ['--file', '.git/merge-message'],
    ['--file=.git/merge-message', ''],
    ['--fi=.git/merge-message', ''],
  ])('reads a leader-only merge message option %s %s', async (first, second) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '.git', 'merge-message'), 'leader merge message\n');
    const mergeOptions = second ? `${first} ${second}` : first;
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, mergeOptions);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'log', '-1', '--format=%s')).toBe('leader merge message');
  });

  it.skipIf(!sshSigningAvailable)('uses a Git install shell when no sh is in PATH for a leader-only defaultKeyCommand', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
    const { pub } = createKey(repoRoot, 'default-key-seed');
    const marker = join(repoRoot, '..', 'default-key-ran');
    const argsFile = join(repoRoot, '..', 'default-key-args');
    writeFileSync(join(repoRoot, '.git', 'default-key'), [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > ${JSON.stringify(argsFile)}`,
      `printf 'ran\\n' > ${JSON.stringify(marker)}`,
      `printf '%s\\n' ${JSON.stringify('key::' + pub)}`,
      '',
    ].join('\n'), { mode: 0o755 });
    const signer = join(repoRoot, '..', 'fake-ssh-signer');
    writeFileSync(signer, [
      '#!/bin/sh',
      'for last in "$@"; do :; done',
      `printf 'fake signature\\n' > "$last.sig"`,
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    const root = join(repoRoot, '..', 'no-path-shell');
    const pathDir = join(root, 'path');
    const execRoot = join(root, 'git-install');
    mkdirSync(pathDir, { recursive: true });
    mkdirSync(join(execRoot, 'bin'), { recursive: true });
    const gitShim = join(pathDir, 'git');
    writeFileSync(gitShim, [
      '#!/bin/sh',
      'if [ "$#" -eq 1 ] && [ "$1" = "--exec-path" ]; then',
      `  printf '%s\\n' ${JSON.stringify(execRoot)}`,
      '  exit 0',
      'fi',
      `exec ${JSON.stringify(realGit)} "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    symlinkSync('/bin/sh', join(execRoot, 'bin', 'sh.exe'));
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'gpg.format', 'ssh');
    git(repoRoot, 'config', '--file', policy, 'commit.gpgSign', 'true');
    git(repoRoot, 'config', '--file', policy, 'gpg.ssh.defaultKeyCommand', '.git/default-key --flag "two words"');
    git(repoRoot, 'config', '--file', policy, 'gpg.ssh.program', signer);
    const handle = await start();
    vi.stubEnv('PATH', pathDir);
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(marker, 'utf-8')).toBe('ran\n');
    expect(readFileSync(argsFile, 'utf-8')).toBe('--flag\ntwo words\n');
  });

  it.each([
    'test a != .git/local && [ a != .git/x ] && false .git/v && expr .git/y : .git/y; : .git/z && true .git/w; record-cwd-filter',
    'if test a != .git/local; then record-cwd-filter; fi',
    'test a != .git/local < /dev/null && record-cwd-filter',
  ])('runs a filter that only uses a leader path as a string in the leader checkout: %s', async (command) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const marker = join(repoRoot, '..', 'filter-cwd');
    const bin = join(repoRoot, '..', 'filter-bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'record-cwd-filter'), [
      '#!/bin/sh',
      `pwd >> ${JSON.stringify(marker)}`,
      'cat',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=cwd\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.cwd.clean', command);
    git(repoRoot, 'config', '--file', policy, 'filter.cwd.smudge', command);
    git(repoRoot, 'config', '--file', policy, 'filter.cwd.required', 'true');
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    const cwds = readFileSync(marker, 'utf-8').trim().split('\n');
    expect(cwds.length).toBeGreaterThan(0);
    expect(cwds.every(cwd => cwd === repoRoot)).toBe(true);
  });

  it.each([
    'test -f .git/local && [ -s .git/x ] && [ .git/a -nt .git/b ] && record-cwd-filter',
    'if test -f .git/local; then record-cwd-filter; fi',
    ': < .git/local && record-cwd-filter',
  ])('runs a filter that opens or tests a leader path in the leader checkout: %s', async (command) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const marker = join(repoRoot, '..', 'filter-cwd');
    const bin = join(repoRoot, '..', 'filter-bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'record-cwd-filter'), [
      '#!/bin/sh',
      `pwd >> ${JSON.stringify(marker)}`,
      'cat',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.git', 'local'), 'x');
    writeFileSync(join(repoRoot, '.git', 'x'), 'x');
    writeFileSync(join(repoRoot, '.git', 'b'), 'x');
    writeFileSync(join(repoRoot, '.git', 'a'), 'x');
    utimesSync(join(repoRoot, '.git', 'b'), new Date(1000), new Date(1000));
    utimesSync(join(repoRoot, '.git', 'a'), new Date(2000), new Date(2000));
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=cwd\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.cwd.clean', command);
    git(repoRoot, 'config', '--file', policy, 'filter.cwd.smudge', command);
    git(repoRoot, 'config', '--file', policy, 'filter.cwd.required', 'true');
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    const cwds = readFileSync(marker, 'utf-8').trim().split('\n');
    expect(cwds.every(cwd => cwd === repoRoot)).toBe(true);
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
});
