import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureIntegrationBranch,
  integrationBranchStatus,
  syncIntegrationBranch,
} from '../index.js';
import { cleanupFixture, commitFile, configure, createRepo, git, scenarioRepo, setupFixture } from './fixtures.js';

let root = '';

beforeEach(() => {
  root = setupFixture();
});

afterEach(() => {
  cleanupFixture();
});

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

  it('refresh-remotes resolves base and source refs through custom fetch destinations', () => {
    const repo = scenarioRepo();
    const bare = join(root, 'custom-inputs.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/custom/*');
    git(repo, 'push', '-q', 'origin', 'main', 'a', 'b');
    git(repo, 'fetch', '-q', 'origin');
    configureIntegrationBranch({
      repoPath: repo,
      baseRef: 'custom/main',
      integrationBranch: 'integration',
      sourceRefs: ['custom/a', 'custom/b'],
    });
    syncIntegrationBranch({ repoPath: repo, execute: true });

    const other = join(root, 'other-custom-inputs');
    git(root, 'clone', '-q', bare, other);
    git(other, 'checkout', '-q', '-b', 'a', 'origin/a');
    commitFile(other, 'a2.txt', 'a2\n', 'a2');
    git(other, 'push', '-q', 'origin', 'a');

    expect(integrationBranchStatus({ repoPath: repo }).status).toBe('in_sync');
    const status = integrationBranchStatus({ repoPath: repo, refreshRemotes: true });
    expect(status.remote_refresh.remotes).toEqual(['origin']);
    expect(status.drift_reasons.map((reason) => reason.kind)).toEqual(['source_ref_moved']);
    expect(status.resolved.sources[0].sha).toBe(git(other, 'rev-parse', 'HEAD'));
    const synced = syncIntegrationBranch({ repoPath: repo, execute: true });
    expect(synced.candidate_source).toBe('incremental');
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
