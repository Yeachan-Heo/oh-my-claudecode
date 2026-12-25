/**
 * mr_checkout and mr_push must not run the git hooks that the author of a merge request committed.
 *
 * Git runs for real in temporary repositories: the origin is reached through a fake ssh that runs git's upload-pack and
 * receive-pack locally. Only the GitLab API is a stub (glabJson). Each hook only creates an empty marker file, so a marker
 * means that the hook ran. The user's repository sets core.hooksPath to a tracked directory, so a relative path would name
 * the author's hooks inside each worktree; no hook of the merge request may run in any of the git calls of the worktree.
 */

import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitlabTarget } from '../tools/gitlab/glab.js';
import { checkoutMergeRequest, pushMergeRequest, worktreePath } from '../tools/gitlab/worktree.js';

const HOOKS = ['post-checkout', 'post-merge', 'pre-push', 'reference-transaction'] as const;
const TARGET: GitlabTarget = { project: 'group/project', host: 'gitlab.test' };

const fixture = vi.hoisted(() => ({ user: '' }));

vi.mock('../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/worktree-paths.js')>();
  return {
    ...actual,
    validateWorkingDirectory: () => fixture.user,
    projectOmcRoot: (root: string) => join(root, '.omc'),
  };
});

// Only the API is stubbed; runProcess stays real, because git runs for real.
vi.mock('../tools/gitlab/glab.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tools/gitlab/glab.js')>();
  return {
    ...actual,
    glabJson: vi.fn(async (_target: unknown, endpoint: string) => {
      if (endpoint === 'projects/group%2Fproject/merge_requests/1') {
        return { source_branch: 'feature', source_project_id: 7, target_project_id: 7 };
      }
      if (endpoint === 'projects/7') return { path_with_namespace: 'group/project' };
      throw new Error(`unexpected glab endpoint ${endpoint}`);
    }),
  };
});

// Stands in for ssh: git puts the remote command last and it runs upload-pack or receive-pack in REMOTE_ROOT, nothing else.
const FAKE_SSH = `#!/bin/sh
for last; do :; done
eval "set -- $last"
case "$1" in
  git-upload-pack) service=upload-pack ;;
  git-receive-pack) service=receive-pack ;;
  *) echo "fake ssh: refused $1" >&2; exit 1 ;;
esac
cd "$REMOTE_ROOT" && exec git "$service" "$2"
`;

const savedEnv = { ...process.env };
let root = '';
let remoteRepo = '';
let author = '';
let worktree = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function sha(cwd: string, rev: string): string {
  return git(cwd, 'rev-parse', rev).trim();
}

function remoteSha(ref: string): string {
  return sha(remoteRepo, ref);
}

function markerExists(name: string): boolean {
  return existsSync(join(root, 'markers', name));
}

function writeHooks(dir: string): void {
  mkdirSync(join(dir, '.githooks'), { recursive: true });
  for (const name of HOOKS) {
    const file = join(dir, '.githooks', name);
    writeFileSync(file, `#!/bin/sh\ntouch '${join(root, 'markers', name)}'\n`);
    chmodSync(file, 0o755);
  }
}

/** The author's merge request: a commit with the three hooks, pushed to the source branch and to the merge request ref. */
function authorCommit(message: string): void {
  git(author, 'add', '-A');
  git(author, 'commit', '-q', '-m', message);
  git(author, 'push', '-q', 'origin', 'HEAD:refs/heads/feature', 'HEAD:refs/merge-requests/1/head');
}

function setUp(): void {
  root = mkdtempSync(join(tmpdir(), 'omc-worktree-hooks-'));
  remoteRepo = join(root, 'remote', 'group', 'project.git');
  author = join(root, 'author');
  const user = join(root, 'user');
  const bin = join(root, 'bin');

  process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_AUTHOR_NAME = 'MR author';
  process.env.GIT_AUTHOR_EMAIL = 'author@example.test';
  process.env.GIT_COMMITTER_NAME = 'MR author';
  process.env.GIT_COMMITTER_EMAIL = 'author@example.test';
  process.env.REMOTE_ROOT = join(root, 'remote');
  mkdirSync(join(root, 'markers'), { recursive: true });
  mkdirSync(join(root, 'remote', 'group'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'fake-ssh'), FAKE_SSH);
  chmodSync(join(bin, 'fake-ssh'), 0o755);
  process.env.GIT_SSH_COMMAND = join(bin, 'fake-ssh');

  git(root, 'init', '--bare', '-q', '-b', 'main', remoteRepo);
  git(root, 'init', '-q', '-b', 'main', author);
  git(author, 'remote', 'add', 'origin', remoteRepo);
  writeHooks(author);
  writeFileSync(join(author, 'README'), 'one\n');
  authorCommit('MR commit with hooks');

  git(root, 'init', '-q', '-b', 'main', user);
  mkdirSync(join(user, '.githooks'));
  writeFileSync(join(user, '.githooks', '.keep'), '');
  git(user, 'add', '-A');
  git(user, 'commit', '-q', '-m', 'user repository');
  git(user, 'config', 'core.hooksPath', '.githooks');
  git(user, 'remote', 'add', 'origin', 'gitlab.test:group/project.git');
  fixture.user = user;
  worktree = worktreePath(TARGET, 1);
}

function tearDown(): void {
  rmSync(root, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
}

describe.skipIf(process.platform === 'win32')('git hooks of a merge request are not run', () => {
  beforeEach(setUp);
  afterEach(tearDown);

  it('mr_checkout does not run the post-checkout hook of the MR commit', async () => {
    await checkoutMergeRequest(TARGET, 1);

    expect(markerExists('post-checkout')).toBe(false);
    expect(markerExists('reference-transaction')).toBe(false);
    expect(sha(worktree, 'HEAD')).toBe(remoteSha('refs/merge-requests/1/head'));
  });

  it('a second mr_checkout after a new MR commit does not run the post-merge hook of that commit', async () => {
    await checkoutMergeRequest(TARGET, 1);
    const first = sha(worktree, 'HEAD');
    writeFileSync(join(author, 'README'), 'two\n');
    authorCommit('MR commit two');

    await checkoutMergeRequest(TARGET, 1);

    expect(markerExists('post-merge')).toBe(false);
    expect(markerExists('reference-transaction')).toBe(false);
    expect(sha(worktree, 'HEAD')).not.toBe(first);
    expect(sha(worktree, 'HEAD')).toBe(remoteSha('refs/merge-requests/1/head'));
  });

  it('mr_push does not run the pre-push hook of the MR commit', async () => {
    await checkoutMergeRequest(TARGET, 1);
    writeFileSync(join(worktree, 'README'), 'local\n');
    git(worktree, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-am', 'local change');
    const pushed = sha(worktree, 'HEAD');

    await pushMergeRequest(TARGET, 1);

    expect(markerExists('pre-push')).toBe(false);
    expect(markerExists('reference-transaction')).toBe(false);
    expect(remoteSha('refs/heads/feature')).toBe(pushed);
  });

  it('an onbranch includeIf that gives the main worktree an absolute hooksPath leaves the MR hooks not run', async () => {
    const user = join(root, 'user');
    const mainHooks = join(root, 'main-hooks');
    mkdirSync(mainHooks);
    const mainHook = join(mainHooks, 'pre-push');
    writeFileSync(mainHook, `#!/bin/sh\ntouch '${join(root, 'markers', 'main-pre-push')}'\n`);
    chmodSync(mainHook, 0o755);
    const include = join(root, 'main.gitconfig');
    writeFileSync(include, `[core]\n\thooksPath = ${mainHooks}\n`);
    git(user, 'config', '--local', 'includeIf.onbranch:main.path', include);
    expect(git(user, 'config', '--get', 'core.hooksPath').trim()).toBe(mainHooks);

    await checkoutMergeRequest(TARGET, 1);
    expect(markerExists('reference-transaction')).toBe(false);
    expect(git(worktree, 'config', '--type=path', '--get', 'core.hooksPath').trim()).toBe('.githooks');
    writeFileSync(join(worktree, 'README'), 'local\n');
    git(worktree, 'commit', '-q', '-am', 'local change');
    await pushMergeRequest(TARGET, 1);

    expect(markerExists('post-checkout')).toBe(false);
    expect(markerExists('pre-push')).toBe(false);
    expect(markerExists('main-pre-push')).toBe(false);
  });

  it('mr_push runs the pre-push hook of the user repository in .git/hooks', async () => {
    git(join(root, 'user'), 'config', '--unset', 'core.hooksPath');
    const userHook = join(root, 'user', '.git', 'hooks', 'pre-push');
    writeFileSync(userHook, `#!/bin/sh\ntouch '${join(root, 'markers', 'user-pre-push')}'\n`);
    chmodSync(userHook, 0o755);
    await checkoutMergeRequest(TARGET, 1);
    writeFileSync(join(worktree, 'README'), 'local\n');
    git(worktree, 'commit', '-q', '-am', 'local change');

    await pushMergeRequest(TARGET, 1);

    expect(markerExists('user-pre-push')).toBe(true);
    expect(markerExists('pre-push')).toBe(false);
  });
});
