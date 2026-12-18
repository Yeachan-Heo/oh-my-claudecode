import { execFileSync } from 'child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDockerOciProvider } from '../docker-oci.js';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider } from '../local-worktree.js';
import { SandboxError, type FidelityTier, type SandboxHandle, type SandboxProvider } from '../spi.js';
import { installFakeDocker } from './fake-docker.js';

/** One provider with a sandbox ready to snapshot, and a tier above what it reaches. */
interface Subject {
  readonly provider: SandboxProvider;
  readonly handle: SandboxHandle;
  readonly unreachable: { readonly tier: FidelityTier; readonly prepare: () => void };
  readonly dispose: () => void;
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function localSubject(): Subject {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-conformance-')));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'owner@example.invalid']);
  git(repo, ['config', 'user.name', 'owner']);
  writeFileSync(join(repo, 'a.txt'), 'original\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-q', '-m', 'init']);
  writeFileSync(join(repo, 'b.txt'), 'untracked\n');
  return {
    provider: createLocalWorktreeProvider(repo),
    handle: LOCAL_WORKTREE_HANDLE,
    // local_worktree reaches filesystem_only, so the next tier is out of reach with nothing to prepare.
    unreachable: { tier: 'filesystem_and_env', prepare: () => undefined },
    dispose: () => rmSync(repo, { recursive: true, force: true }),
  };
}

function dockerSubject(): Subject {
  const root = mkdtempSync(join(tmpdir(), 'omc-sandbox-conformance-docker-'));
  const docker = installFakeDocker(root);
  const provider = createDockerOciProvider(join(root, 'state', 'sandbox', 'registry.json'));
  const handle = provider.attach('ctr');
  return {
    provider,
    handle,
    // Process tiers need a paused container first; docker reaches filesystem_and_env, so a process tier is out of reach.
    unreachable: { tier: 'process_tree_quiesced', prepare: () => { provider.pause(handle); } },
    dispose: () => {
      docker.restore();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof SandboxError ? error.code : 'not-a-sandbox-error';
  }
  return undefined;
}

function conformance(name: string, make: () => Subject): void {
  describe(`sandbox provider conformance: ${name}`, () => {
    let subject: Subject;

    beforeEach(() => {
      subject = make();
    });

    afterEach(() => {
      subject.dispose();
    });

    it('refuses resume of a running sandbox (I3)', () => {
      expect(codeOf(() => subject.provider.resume(subject.handle))).toBe('resume_not_paused');
    });

    it('refuses a process-tier snapshot of a running sandbox without a pause (I1)', () => {
      expect(codeOf(() => subject.provider.snapshot(subject.handle, { target_tier: 'process_tree_quiesced' })))
        .toBe('snapshot_requires_pause');
    });

    it('refuses a tier above what the provider reaches', () => {
      subject.unreachable.prepare();
      expect(codeOf(() => subject.provider.snapshot(subject.handle, { target_tier: subject.unreachable.tier })))
        .toBe('fidelity_unavailable');
    });

    it('lists the snapshot and the branch, and forks an unknown snapshot as not found', () => {
      const snapshot = subject.provider.snapshot(subject.handle, { target_tier: 'filesystem_only' });
      const branch = subject.provider.fork(snapshot.snapshot_id);

      const listing = subject.provider.list();
      expect(listing.snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);
      expect(listing.branches.map((item) => item.branch_isolation_id)).toEqual([branch.branch_isolation_id]);

      expect(codeOf(() => subject.provider.fork('ffffffffffff'))).toBe('snapshot_not_found');
    });

    it('destroys a branch idempotently', () => {
      const snapshot = subject.provider.snapshot(subject.handle, { target_tier: 'filesystem_only' });
      const branch = subject.provider.fork(snapshot.snapshot_id);

      subject.provider.destroy(branch.branch_isolation_id);
      expect(() => subject.provider.destroy(branch.branch_isolation_id)).not.toThrow();
      expect(() => subject.provider.destroy('000000000000')).not.toThrow();
    });

    it('keeps a snapshot another branch still holds when one branch is destroyed', () => {
      const snapshot = subject.provider.snapshot(subject.handle, { target_tier: 'filesystem_only' });
      const leaving = subject.provider.fork(snapshot.snapshot_id);
      const staying = subject.provider.fork(snapshot.snapshot_id);

      subject.provider.destroy(leaving.branch_isolation_id);

      const third = subject.provider.fork(snapshot.snapshot_id);
      subject.provider.destroy(third.branch_isolation_id);
      subject.provider.destroy(staying.branch_isolation_id);
    });

    it('drops the snapshot with its last holder', () => {
      const snapshot = subject.provider.snapshot(subject.handle, { target_tier: 'filesystem_only' });
      const branch = subject.provider.fork(snapshot.snapshot_id);

      subject.provider.release(snapshot.snapshot_id);
      expect(subject.provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);

      subject.provider.destroy(branch.branch_isolation_id);
      expect(subject.provider.list().snapshots).toEqual([]);
      expect(codeOf(() => subject.provider.fork(snapshot.snapshot_id))).toBe('snapshot_not_found');
    });
  });
}

conformance('local_worktree', localSubject);
conformance('docker_oci', dockerSubject);
