import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureIntegrationBranch,
  integrationBranchStatus,
  syncIntegrationBranch,
} from '../index.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgSign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: GIT_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  try {
    git(repo, 'merge-base', '--is-ancestor', ancestor, descendant);
    return true;
  } catch {
    return false;
  }
}

function commitFile(repo: string, path: string, content: string, message: string): string {
  writeFileSync(join(repo, path), content);
  git(repo, 'add', '--', path);
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

function worktreeCount(repo: string): number {
  return git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree ')).length;
}

let root: string;

beforeEach(() => {
  // The feature runs git with the process environment: a merge commit needs an identity,
  // and CI runners have no global git identity.
  vi.stubEnv('GIT_AUTHOR_NAME', 'Test');
  vi.stubEnv('GIT_AUTHOR_EMAIL', 'test@example.invalid');
  vi.stubEnv('GIT_COMMITTER_NAME', 'Test');
  vi.stubEnv('GIT_COMMITTER_EMAIL', 'test@example.invalid');
  root = mkdtempSync(join(tmpdir(), 'omc-integration-branch-test-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** A repository on `main` whose `.omc/` state root is git-ignored unless `ignoreOmc` is false. */
function createRepo(ignoreOmc = true): string {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), ignoreOmc ? '.omc/\n' : '');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

/** `main` with branches `a` and `b`, each adding a file of its own. */
function scenarioRepo(): string {
  const repo = createRepo();
  commitFile(repo, 'base.txt', 'base\n', 'base');
  git(repo, 'checkout', '-q', '-b', 'a');
  commitFile(repo, 'a.txt', 'a\n', 'a');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'checkout', '-q', '-b', 'b');
  commitFile(repo, 'b.txt', 'b\n', 'b');
  git(repo, 'checkout', '-q', 'main');
  return repo;
}

function configure(repo: string, sourceRefs: string[] = ['a', 'b'], replace = false) {
  return configureIntegrationBranch({
    repoPath: repo,
    baseRef: 'main',
    integrationBranch: 'integration',
    sourceRefs,
    replace,
  });
}

describe('configure', () => {
  it('writes the plan under the git-ignored OMC state root with an empty sync receipt', () => {
    const repo = scenarioRepo();
    const payload = configure(repo);

    expect(payload.changed).toBe(true);
    expect(payload.plan.last_sync).toBeNull();
    expect(payload.plan.source_refs).toEqual(['a', 'b']);
    expect(payload.plan_file.endsWith(join('.omc', 'integration-branch.json'))).toBe(true);
    expect(existsSync(payload.plan_file)).toBe(true);
  });

  it('writes the plan under OMC_STATE_DIR when that puts the state root outside the repository', () => {
    const repo = scenarioRepo();
    vi.stubEnv('OMC_STATE_DIR', join(root, 'state'));
    const payload = configure(repo);
    expect(payload.plan_file.startsWith(join(root, 'state'))).toBe(true);
    expect(existsSync(payload.plan_file)).toBe(true);
  });

  it('refuses a base or source alias that resolves to the integration branch', () => {
    const repo = scenarioRepo();
    expect(() =>
      configureIntegrationBranch({
        repoPath: repo,
        baseRef: 'HEAD',
        integrationBranch: 'main',
        sourceRefs: ['a'],
        replace: false,
      }),
    ).toThrow(/must not also be the configured base ref/);
    expect(() =>
      configureIntegrationBranch({
        repoPath: repo,
        baseRef: 'refs/heads/main',
        integrationBranch: 'main',
        sourceRefs: ['a'],
        replace: false,
      }),
    ).toThrow(/must not also be the configured base ref/);
    expect(() =>
      configureIntegrationBranch({
        repoPath: repo,
        baseRef: 'a',
        integrationBranch: 'main',
        sourceRefs: ['HEAD'],
        replace: false,
      }),
    ).toThrow(/must not also be a source branch/);
  });

  it('refuses a symbolic integration branch that points at the base ref', () => {
    const repo = scenarioRepo();
    git(repo, 'symbolic-ref', 'refs/heads/integration', 'refs/heads/main');
    const headBefore = git(repo, 'rev-parse', 'refs/heads/main');
    expect(() => configure(repo)).toThrow(/symbolic ref/);
    expect(git(repo, 'rev-parse', 'refs/heads/main')).toBe(headBefore);
    expect(git(repo, 'symbolic-ref', '--quiet', 'refs/heads/integration')).toBe('refs/heads/main');
  });

  it('refuses status when the configured integration branch became a symbolic ref', () => {
    const repo = scenarioRepo();
    configure(repo);
    git(repo, 'symbolic-ref', 'refs/heads/integration', 'refs/heads/main');
    expect(() => integrationBranchStatus({ repoPath: repo })).toThrow(/symbolic ref/);
  });

  it('refuses a plan file that the repository does not ignore', () => {
    const repo = createRepo(false);
    commitFile(repo, 'base.txt', 'base\n', 'base');
    expect(() => configure(repo, ['main'])).toThrow(/must be ignored/);
  });

  it('refuses a different plan without --replace and resets the receipt with it', () => {
    const repo = scenarioRepo();
    configure(repo);
    expect(() => configure(repo, ['b'])).toThrow(/--replace/);

    const replaced = configure(repo, ['b'], true);
    expect(replaced.plan.source_refs).toEqual(['b']);
    expect(replaced.plan.last_sync).toBeNull();
  });

  it('rejects an integration branch that is also the base ref', () => {
    const repo = scenarioRepo();
    expect(() =>
      configureIntegrationBranch({
        repoPath: repo,
        baseRef: 'main',
        integrationBranch: 'main',
        sourceRefs: ['a'],
      }),
    ).toThrow(/base ref/);
  });
});

describe('status', () => {
  it('reports never_synced for a configured plan without a receipt', () => {
    const repo = scenarioRepo();
    configure(repo);
    const status = integrationBranchStatus({ repoPath: repo });

    expect(status.status).toBe('drifted');
    expect(status.sync_required).toBe(true);
    expect(status.drift_reasons).toEqual([{ kind: 'never_synced' }]);
    expect(status.remote_refresh.requested).toBe(false);
  });

  it('fails when no plan was configured', () => {
    const repo = scenarioRepo();
    expect(() => integrationBranchStatus({ repoPath: repo })).toThrow(/not found/);
  });

  it('refresh-remotes fetches only the configured tracking refs and leaves the bare remote alone', () => {
    const repo = scenarioRepo();
    const bare = join(root, 'origin.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'push', '-q', 'origin', 'main', 'a');
    git(repo, 'fetch', '-q', 'origin');

    configureIntegrationBranch({
      repoPath: repo,
      baseRef: 'origin/main',
      integrationBranch: 'integration',
      sourceRefs: ['origin/a'],
    });
    syncIntegrationBranch({ repoPath: repo, execute: true });

    // A second clone moves the remote's `a` past the receipt.
    const other = join(root, 'other');
    git(root, 'clone', '-q', bare, other);
    git(other, 'checkout', '-q', '-b', 'a', 'origin/a');
    commitFile(other, 'a2.txt', 'a2\n', 'a2');
    git(other, 'push', '-q', 'origin', 'a');
    const bareBefore = git(bare, 'for-each-ref', '--format=%(refname) %(objectname)');

    const status = integrationBranchStatus({ repoPath: repo, refreshRemotes: true });
    expect(status.remote_refresh.remotes).toEqual(['origin']);
    expect(status.drift_reasons.map((reason) => reason.kind)).toEqual(['source_ref_moved']);
    expect(status.resolved.sources[0].sha).toBe(git(other, 'rev-parse', 'HEAD'));

    const synced = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(synced.candidate_source).toBe('incremental');
    expect(git(bare, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(bareBefore);
  });

  it('resolves and refreshes an upstream stored under a custom fetch destination', () => {
    const repo = scenarioRepo();
    const bare = join(root, 'custom-origin.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/custom/*');
    configure(repo);
    const local = syncIntegrationBranch({ repoPath: repo, execute: true }).candidate_sha;
    const tree = git(repo, 'rev-parse', `${local}^{tree}`);
    const remoteOnly = git(repo, 'commit-tree', tree, '-p', String(local), '-m', 'upstream only');
    git(repo, 'push', '-q', 'origin', `${remoteOnly}:refs/heads/integration`);
    git(repo, 'config', 'branch.integration.remote', 'origin');
    git(repo, 'config', 'branch.integration.merge', 'refs/heads/integration');

    const status = integrationBranchStatus({ repoPath: repo, refreshRemotes: true });
    expect(status.resolved.integration.upstream).toMatchObject({
      ref: 'refs/remotes/custom/integration',
      sha: remoteOnly,
    });
    expect(status.drift_reasons.map((reason) => reason.kind)).toContain('integration_remote_head_moved');
    const synced = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(synced.status).toBe('synced');
    expect(synced.candidate_source).toBe('remote_reconciled');
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(remoteOnly);
  });

  it('reports a moved integration upstream as remote_ahead', () => {
    const repo = scenarioRepo();
    const bare = join(root, 'origin.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(repo, 'remote', 'add', 'origin', bare);
    configure(repo);
    const local = syncIntegrationBranch({ repoPath: repo, execute: true }).candidate_sha;

    // The upstream gets one commit the local integration branch does not have.
    const tree = git(repo, 'rev-parse', `${local}^{tree}`);
    const remoteOnly = git(repo, 'commit-tree', tree, '-p', String(local), '-m', 'upstream only');
    git(repo, 'push', '-q', 'origin', `${remoteOnly}:refs/heads/integration`);
    git(repo, 'config', 'branch.integration.remote', 'origin');
    git(repo, 'config', 'branch.integration.merge', 'refs/heads/integration');
    git(repo, 'fetch', '-q', 'origin');

    const status = integrationBranchStatus({ repoPath: repo });
    expect(status.drift_reasons.map((reason) => reason.kind)).toContain('integration_remote_head_moved');

    const synced = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(synced.status).toBe('synced');
    expect(synced.candidate_source).toBe('remote_reconciled');
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(remoteOnly);
  });
});

describe('sync without --execute', () => {
  it('builds a candidate in a temporary worktree and leaves the integration branch untouched', () => {
    const repo = scenarioRepo();
    configure(repo);
    const preview = syncIntegrationBranch({ repoPath: repo });

    expect(preview.status).toBe('preview_ready');
    expect(preview.executed).toBe(false);
    expect(preview.candidate_tree_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(() => git(repo, 'rev-parse', '--verify', 'refs/heads/integration')).toThrow();
    expect(worktreeCount(repo)).toBe(1);
    expect(integrationBranchStatus({ repoPath: repo }).drift_reasons).toEqual([{ kind: 'never_synced' }]);
  });
});

describe('sync --execute', () => {
  it('moves the integration branch to a commit holding every source and reads back in sync', () => {
    const repo = scenarioRepo();
    configure(repo);
    const synced = syncIntegrationBranch({ repoPath: repo, execute: true });

    expect(synced.status).toBe('synced');
    expect(synced.updated).toBe(true);
    expect(synced.candidate_source).toBe('built');
    expect(git(repo, 'show', 'refs/heads/integration:a.txt')).toBe('a');
    expect(git(repo, 'show', 'refs/heads/integration:b.txt')).toBe('b');
    expect(integrationBranchStatus({ repoPath: repo }).status).toBe('in_sync');
    expect(worktreeCount(repo)).toBe(1);
  });

  it('rebuilds incrementally when a source moved past the receipt', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });
    const previousA = git(repo, 'rev-parse', 'refs/heads/a');

    git(repo, 'checkout', '-q', 'a');
    commitFile(repo, 'a2.txt', 'a2\n', 'a2');
    git(repo, 'checkout', '-q', 'main');

    expect(integrationBranchStatus({ repoPath: repo }).drift_reasons.map((reason) => reason.kind)).toEqual([
      'source_ref_moved',
    ]);
    const synced = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(synced.candidate_source).toBe('incremental');
    expect(isAncestor(repo, previousA, 'refs/heads/integration')).toBe(true);
    expect(integrationBranchStatus({ repoPath: repo }).status).toBe('in_sync');
  });

  it('fails on a conflict with the conflicted files, leaves the branch and removes the candidate', () => {
    const repo = createRepo();
    commitFile(repo, 'shared.txt', 'one\n', 'base');
    git(repo, 'checkout', '-q', '-b', 'a');
    commitFile(repo, 'shared.txt', 'a\n', 'a');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'checkout', '-q', '-b', 'b');
    commitFile(repo, 'shared.txt', 'b\n', 'b');
    git(repo, 'checkout', '-q', 'main');
    configure(repo);

    const result = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('merge_failed');
    expect(result.source_ref).toBe('b');
    expect(result.conflicted_files).toEqual(['shared.txt']);
    expect(result.updated).toBe(false);
    expect(() => git(repo, 'rev-parse', '--verify', 'refs/heads/integration')).toThrow();
    expect(worktreeCount(repo)).toBe(1);
  });

  it('runs the user post-checkout hook for the candidate worktree', () => {
    const repo = scenarioRepo();
    const marker = join(root, 'hook-ran');
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, `#!/bin/sh\necho ran > "${marker}"\n`);
    chmodSync(hook, 0o755);

    configure(repo);
    const synced = syncIntegrationBranch({ repoPath: repo, execute: true });

    expect(synced.status).toBe('synced');
    expect(existsSync(marker)).toBe(true);
    expect(worktreeCount(repo)).toBe(1);
  });
});

describe('--candidate-ref', () => {
  it('accepts a manual candidate that holds the base and every source head', () => {
    const repo = scenarioRepo();
    configure(repo);
    git(repo, 'checkout', '-q', '-b', 'manual', 'main');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'a');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'b');
    git(repo, 'checkout', '-q', 'main');

    const preview = syncIntegrationBranch({ repoPath: repo, candidateRef: 'manual' });
    expect(preview.status).toBe('preview_ready');
    expect(preview.candidate_source).toBe('supplied');
    expect(preview.candidate_sha).toBe(git(repo, 'rev-parse', 'manual'));

    const synced = syncIntegrationBranch({ repoPath: repo, candidateRef: 'manual', execute: true });
    expect(synced.status).toBe('synced');
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(git(repo, 'rev-parse', 'manual'));
  });

  it('refuses a manual candidate that lacks one source head', () => {
    const repo = scenarioRepo();
    configure(repo);
    git(repo, 'checkout', '-q', '-b', 'partial', 'main');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'a');
    git(repo, 'checkout', '-q', 'main');

    expect(() => syncIntegrationBranch({ repoPath: repo, candidateRef: 'partial' })).toThrow(
      /does not contain source `b`/,
    );
  });
});

describe('integration head of a supplied candidate after the base moves', () => {
  it('refuses a rebuild that would drop the head of a supplied candidate once the base moved', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    git(repo, 'checkout', '-q', 'integration');
    const localHead = commitFile(repo, 'fix.txt', 'fix\n', 'fix on integration');
    git(repo, 'checkout', '-q', '-b', 'manual', localHead);
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'a');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'b');
    git(repo, 'checkout', '-q', 'main');
    expect(syncIntegrationBranch({ repoPath: repo, candidateRef: 'manual', execute: true }).status).toBe('synced');
    const suppliedHead = git(repo, 'rev-parse', 'refs/heads/integration');

    // The base moves, so no incremental candidate applies and a rebuild from the base and sources drops fix.txt.
    commitFile(repo, 'base2.txt', 'base2\n', 'base moves');
    const preview = syncIntegrationBranch({ repoPath: repo });
    expect(preview.dropped_integration_sha).toBe(suppliedHead);
    expect(() => syncIntegrationBranch({ repoPath: repo, execute: true })).toThrow(suppliedHead);
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(suppliedHead);
  });
});

describe('pushed integration branch and rewritten sources', () => {
  it('keeps the commits of a rewritten source on the pushed branch, and the branch stays in sync with its upstream', () => {
    const repo = scenarioRepo();
    const remote = join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', remote);
    git(repo, 'remote', 'add', 'origin', remote);
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });
    git(repo, 'push', '-q', '-u', 'origin', 'integration');

    // Rewrite source a so that a.txt, which the pushed branch holds, is gone.
    git(repo, 'checkout', '-q', 'a');
    git(repo, 'reset', '-q', '--hard', 'main');
    commitFile(repo, 'a3.txt', 'a3\n', 'a3 replaces a');
    git(repo, 'checkout', '-q', 'main');

    expect(syncIntegrationBranch({ repoPath: repo, execute: true }).status).toBe('synced');
    // The pushed head is kept as an ancestor, so the old a.txt stays and the branch is in sync with origin.
    expect(git(repo, 'show', 'refs/heads/integration:a.txt')).toBe('a');
    expect(git(repo, 'show', 'refs/heads/integration:a3.txt')).toBe('a3');
    expect(isAncestor(repo, 'refs/remotes/origin/integration', 'refs/heads/integration')).toBe(true);
  });
});

describe('boundaries of --execute', () => {
  it('refuses to move a dirty checked-out integration branch and leaves its head unchanged', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });
    const integrationHead = git(repo, 'rev-parse', 'refs/heads/integration');

    git(repo, 'checkout', '-q', 'a');
    commitFile(repo, 'a2.txt', 'a2\n', 'a2');
    git(repo, 'checkout', '-q', 'integration');
    writeFileSync(join(repo, 'dirty.txt'), 'uncommitted\n');

    expect(syncIntegrationBranch({ repoPath: repo }).status).toBe('preview_ready');
    expect(() => syncIntegrationBranch({ repoPath: repo, execute: true })).toThrow(/dirty/);
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(integrationHead);
  });

  it('resets a clean checked-out integration branch to the candidate', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    git(repo, 'checkout', '-q', 'a');
    commitFile(repo, 'a2.txt', 'a2\n', 'a2');
    git(repo, 'checkout', '-q', 'integration');

    const synced = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(synced.status).toBe('synced');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'refs/heads/integration'));
    expect(existsSync(join(repo, 'a2.txt'))).toBe(true);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it.skipIf(process.platform === 'win32')('refuses to overwrite a tracked edit saved after the clean check and keeps the branch head', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    git(repo, 'checkout', '-q', 'a');
    commitFile(repo, 'a.txt', 'a changed\n', 'change a');
    git(repo, 'checkout', '-q', 'integration');
    const before = git(repo, 'rev-parse', 'refs/heads/integration');

    const wrapperDir = join(root, 'bin-edit');
    mkdirSync(wrapperDir);
    const marker = join(wrapperDir, 'raced');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const wrapper = join(wrapperDir, 'git');
    writeFileSync(wrapper, [
      '#!/bin/sh',
      `"${realGit}" "$@"`,
      'code=$?',
      `if [ "$1" = "status" ] && [ "$2" = "--porcelain" ] && [ ! -f "${marker}" ]; then`,
      `  touch "${marker}"`,
      '  printf "local edit\\n" > a.txt',
      'fi',
      'exit $code',
    ].join('\n') + '\n');
    chmodSync(wrapper, 0o755);
    vi.stubEnv('PATH', `${wrapperDir}:${process.env.PATH ?? ''}`);

    expect(() => syncIntegrationBranch({ repoPath: repo, execute: true })).toThrow(/not uptodate|Cannot merge/);
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(before);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('local edit\n');
    expect(existsSync(join(repo, 'a2.txt'))).toBe(false);
  });

  it('syncs a new integration branch in a SHA-256 repository', () => {
    const repo = join(root, 'sha256-repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '--object-format=sha256', '-b', 'main');
    writeFileSync(join(repo, '.gitignore'), '.omc/\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'init');
    commitFile(repo, 'base.txt', 'base\n', 'base');
    git(repo, 'checkout', '-q', '-b', 'a');
    commitFile(repo, 'a.txt', 'a\n', 'a');
    git(repo, 'checkout', '-q', '-b', 'b', 'main');
    commitFile(repo, 'b.txt', 'b\n', 'b');
    git(repo, 'checkout', '-q', 'main');
    configure(repo);

    const synced = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(synced.status).toBe('synced');
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toHaveLength(64);
  });

  it.skipIf(process.platform === 'win32')('refuses when the checked-out integration branch advances during the sync checks', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    git(repo, 'checkout', '-q', 'a');
    commitFile(repo, 'a2.txt', 'a2\n', 'a2');
    git(repo, 'checkout', '-q', 'integration');

    const wrapperDir = join(root, 'bin');
    mkdirSync(wrapperDir);
    const marker = join(wrapperDir, 'raced');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const wrapper = join(wrapperDir, 'git');
    writeFileSync(wrapper, [
      '#!/bin/sh',
      `"${realGit}" "$@"`,
      'code=$?',
      `if [ "$1" = "status" ] && [ "$2" = "--porcelain" ] && [ ! -f "${marker}" ]; then`,
      `  touch "${marker}"`,
      '  echo concurrent > concurrent.txt',
      `  "${realGit}" add concurrent.txt`,
      `  "${realGit}" -c commit.gpgSign=false commit -q -m concurrent`,
      'fi',
      'exit $code',
    ].join('\n') + '\n');
    chmodSync(wrapper, 0o755);
    vi.stubEnv('PATH', `${wrapperDir}:${process.env.PATH ?? ''}`);

    expect(() => syncIntegrationBranch({ repoPath: repo, execute: true })).toThrow(/changed while the candidate was being built/);
    expect(existsSync(join(repo, 'concurrent.txt'))).toBe(true);
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('concurrent');
  });
});

describe('integration head that a candidate would drop', () => {
  it('reports and refuses a rebuild that would drop a commit made on the integration branch', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    git(repo, 'checkout', '-q', 'integration');
    const localHead = commitFile(repo, 'fix.txt', 'fix\n', 'fix on integration');
    git(repo, 'checkout', '-q', 'a');
    commitFile(repo, 'a2.txt', 'a2\n', 'a2');
    git(repo, 'checkout', '-q', 'main');

    const preview = syncIntegrationBranch({ repoPath: repo });
    expect(preview.status).toBe('preview_ready');
    expect(preview.dropped_integration_sha).toBe(localHead);

    expect(() => syncIntegrationBranch({ repoPath: repo, execute: true })).toThrow(localHead);
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(localHead);
  });

  it('accepts a supplied candidate that merges the integration head with sources that moved', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    // Both sources move after the first sync, so the merges below are real merges.
    git(repo, 'checkout', '-q', 'a');
    commitFile(repo, 'a2.txt', 'a2\n', 'a2');
    git(repo, 'checkout', '-q', 'b');
    commitFile(repo, 'b2.txt', 'b2\n', 'b2');

    git(repo, 'checkout', '-q', 'integration');
    const localHead = commitFile(repo, 'fix.txt', 'fix\n', 'fix on integration');
    git(repo, 'checkout', '-q', '-b', 'manual', localHead);
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'a');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'b');
    git(repo, 'checkout', '-q', 'main');

    const preview = syncIntegrationBranch({ repoPath: repo, candidateRef: 'manual' });
    expect(preview.dropped_integration_sha).toBeNull();

    const synced = syncIntegrationBranch({ repoPath: repo, candidateRef: 'manual', execute: true });
    expect(synced.status).toBe('synced');
    expect(isAncestor(repo, localHead, 'refs/heads/integration')).toBe(true);
    expect(git(repo, 'show', 'refs/heads/integration:a2.txt')).toBe('a2');
    expect(git(repo, 'show', 'refs/heads/integration:b2.txt')).toBe('b2');
  });

  it('refuses the first sync over a branch that already holds commits of its own', () => {
    const repo = scenarioRepo();
    git(repo, 'checkout', '-q', '-b', 'integration', 'main');
    const ownHead = commitFile(repo, 'mine.txt', 'mine\n', 'work on integration');
    git(repo, 'checkout', '-q', 'main');
    configure(repo);

    expect(syncIntegrationBranch({ repoPath: repo }).dropped_integration_sha).toBe(ownHead);
    expect(() => syncIntegrationBranch({ repoPath: repo, execute: true })).toThrow(ownHead);
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(ownHead);
  });
});

describe('carries_supplied through later syncs', () => {
  it('keeps the supplied flag through an incremental sync, so a later base move still refuses to drop the head', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    git(repo, 'checkout', '-q', 'integration');
    const localHead = commitFile(repo, 'fix.txt', 'fix\n', 'fix on integration');
    git(repo, 'checkout', '-q', '-b', 'manual', localHead);
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'a');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'b');
    git(repo, 'checkout', '-q', 'main');
    expect(syncIntegrationBranch({ repoPath: repo, candidateRef: 'manual', execute: true }).status).toBe('synced');

    // Source a moves forward: the incremental sync merges its new commit onto the supplied head.
    git(repo, 'checkout', '-q', 'a');
    commitFile(repo, 'a2.txt', 'a2\n', 'a2');
    git(repo, 'checkout', '-q', 'main');
    const incremental = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(incremental.candidate_source).toBe('incremental');
    expect(incremental.status).toBe('synced');
    const head = git(repo, 'rev-parse', 'refs/heads/integration');

    // The base moves: a rebuild from base and sources would drop fix.txt, so it is refused.
    commitFile(repo, 'base2.txt', 'base2\n', 'base moves');
    expect(syncIntegrationBranch({ repoPath: repo }).dropped_integration_sha).toBe(head);
    expect(() => syncIntegrationBranch({ repoPath: repo, execute: true })).toThrow(head);
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(head);
  });

  it('keeps the head of a local commit when a diverged upstream is reconciled, so a later base move refuses to drop it', () => {
    const repo = scenarioRepo();
    const remote = join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', remote);
    git(repo, 'remote', 'add', 'origin', remote);
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });
    const builtHead = git(repo, 'rev-parse', 'refs/heads/integration');
    git(repo, 'push', '-q', '-u', 'origin', 'integration');

    // A teammate pushes on top of the pushed head, and the user commits fix.txt locally: the branches diverge.
    git(repo, 'checkout', '-q', '-b', 'teammate', builtHead);
    const upstreamHead = commitFile(repo, 'team.txt', 'team\n', 'teammate commit');
    git(repo, 'push', '-q', 'origin', `${upstreamHead}:refs/heads/integration`);
    git(repo, 'checkout', '-q', 'integration');
    const localHead = commitFile(repo, 'fix.txt', 'fix\n', 'fix on integration');

    expect(syncIntegrationBranch({ repoPath: repo, execute: true }).status).toBe('synced');
    const merged = git(repo, 'rev-parse', 'refs/heads/integration');
    expect(isAncestor(repo, localHead, merged)).toBe(true);
    expect(isAncestor(repo, upstreamHead, merged)).toBe(true);

    // The base moves: a rebuild from base, upstream and sources would drop fix.txt.
    git(repo, 'checkout', '-q', 'main');
    commitFile(repo, 'base2.txt', 'base2\n', 'base moves');
    expect(syncIntegrationBranch({ repoPath: repo }).dropped_integration_sha).toBe(merged);
    expect(() => syncIntegrationBranch({ repoPath: repo, execute: true })).toThrow(merged);
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(merged);
  });

  it('reads a receipt without carries_supplied as carrying commits, so a rebuild refuses to drop the head', () => {
    const repo = scenarioRepo();
    const { plan_file: planFile } = configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });
    const head = git(repo, 'rev-parse', 'refs/heads/integration');

    // A receipt written before the field existed has no carries_supplied.
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    delete plan.last_sync.carries_supplied;
    writeFileSync(planFile, JSON.stringify(plan, null, 2));

    commitFile(repo, 'base2.txt', 'base2\n', 'base moves');
    expect(syncIntegrationBranch({ repoPath: repo }).dropped_integration_sha).toBe(head);
    expect(() => syncIntegrationBranch({ repoPath: repo, execute: true })).toThrow(head);
  });

  it('rebuilds a head that a built sync produced when the base moves, because it holds only built content', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    commitFile(repo, 'base2.txt', 'base2\n', 'base moves');
    expect(syncIntegrationBranch({ repoPath: repo }).dropped_integration_sha).toBeNull();
    const result = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(result.status).toBe('synced');
    expect(result.candidate_source).toBe('built');
    expect(git(repo, 'show', 'refs/heads/integration:base2.txt')).toBe('base2');
  });

  it('keeps the flag false through an incremental sync of a built head, so a later base move still rebuilds it', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    git(repo, 'checkout', '-q', 'a');
    commitFile(repo, 'a2.txt', 'a2\n', 'a2');
    git(repo, 'checkout', '-q', 'main');
    expect(syncIntegrationBranch({ repoPath: repo, execute: true }).candidate_source).toBe('incremental');

    commitFile(repo, 'base2.txt', 'base2\n', 'base moves');
    expect(syncIntegrationBranch({ repoPath: repo, execute: true }).status).toBe('synced');
  });

  it('rebuilds a built head after a source is rewritten, and the branch drops the rewritten commits', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    // Source a is rewritten: its new commit is not a descendant of the one the built head merged.
    git(repo, 'checkout', '-q', 'a');
    git(repo, 'reset', '-q', '--hard', 'main');
    commitFile(repo, 'a3.txt', 'a3\n', 'a rewritten');
    git(repo, 'checkout', '-q', 'main');

    const result = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(result.status).toBe('synced');
    expect(git(repo, 'ls-tree', '--name-only', 'refs/heads/integration').split('\n')).not.toContain('a.txt');
  });

  it('rebuilds a head that a reconciled upstream produced, since that candidate starts from the upstream', () => {
    const repo = scenarioRepo();
    const remote = join(root, 'remote-reconciled.git');
    git(root, 'init', '-q', '--bare', remote);
    git(repo, 'remote', 'add', 'origin', remote);
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });
    const builtHead = git(repo, 'rev-parse', 'refs/heads/integration');
    git(repo, 'push', '-q', '-u', 'origin', 'integration');

    // A teammate pushes on top of the built head; the local branch is behind, so the sync starts from the upstream.
    git(repo, 'checkout', '-q', '-b', 'teammate', builtHead);
    const upstreamHead = commitFile(repo, 'team.txt', 'team\n', 'teammate commit');
    git(repo, 'push', '-q', 'origin', `${upstreamHead}:refs/heads/integration`);

    // The base moves before the reconciling sync, so the candidate merges the new base into the upstream. Its head holds a
    // commit that a rebuild from a later base does not contain, so only the flag keeps the rebuild from refusing.
    git(repo, 'checkout', '-q', 'main');
    commitFile(repo, 'base1.txt', 'base1\n', 'base moves first');
    expect(syncIntegrationBranch({ repoPath: repo, execute: true }).candidate_source).toBe('remote_reconciled');

    commitFile(repo, 'base2.txt', 'base2\n', 'base moves again');
    expect(syncIntegrationBranch({ repoPath: repo, execute: true }).status).toBe('synced');
  });

  it('refuses a supplied candidate that lacks the integration head, and leaves the branch unchanged', () => {
    const repo = scenarioRepo();
    configure(repo);
    syncIntegrationBranch({ repoPath: repo, execute: true });

    git(repo, 'checkout', '-q', 'integration');
    const localHead = commitFile(repo, 'fix.txt', 'fix\n', 'fix on integration');
    git(repo, 'checkout', '-q', '-b', 'nofix', 'main');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'a');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'b');
    git(repo, 'checkout', '-q', 'main');

    expect(syncIntegrationBranch({ repoPath: repo, candidateRef: 'nofix' }).dropped_integration_sha).toBe(localHead);
    expect(() => syncIntegrationBranch({ repoPath: repo, candidateRef: 'nofix', execute: true })).toThrow(localHead);
    expect(git(repo, 'rev-parse', 'refs/heads/integration')).toBe(localHead);
  });
});
