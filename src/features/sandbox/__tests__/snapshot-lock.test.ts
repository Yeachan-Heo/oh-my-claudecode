import { execFileSync } from 'child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider, registryPathFor } from '../local-worktree.js';

/** Set by a test: runs inside `createCheckpoint`, where the registry lock must already be held. */
const checkpointProbe = vi.hoisted(() => ({ onCheckpoint: undefined as (() => void) | undefined }));

vi.mock('../../checkpoint/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../checkpoint/index.js')>();
  return {
    ...actual,
    createCheckpoint: (...args: Parameters<typeof actual.createCheckpoint>) => {
      checkpointProbe.onCheckpoint?.();
      return actual.createCheckpoint(...args);
    },
  };
});

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

describe('local_worktree snapshot and the registry lock', () => {
  let repo: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-lock-')));
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'owner@example.invalid']);
    git(repo, ['config', 'user.name', 'owner']);
    writeFileSync(join(repo, 'a.txt'), 'original\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-q', '-m', 'init']);
  });

  afterEach(() => {
    checkpointProbe.onCheckpoint = undefined;
    rmSync(repo, { recursive: true, force: true });
  });

  it('holds the registry lock from checkpoint creation through registration of its ref', () => {
    const provider = createLocalWorktreeProvider(repo);
    const lockPath = lockPathFor(registryPathFor(repo));
    // A release or destroy that ran between the checkpoint and the registry write could delete the shadow ref, leaving
    // a registered snapshot whose commit is gone; no other sandbox command may take the lock in between.
    const acquiredWhileCreating: unknown[] = [];
    checkpointProbe.onCheckpoint = () => {
      acquiredWhileCreating.push(acquireFileLockSync(lockPath, { timeoutMs: 0 }));
    };

    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });

    expect(acquiredWhileCreating).toEqual([null]);
    expect(provider.list().snapshots.map((item) => item.snapshot_id)).toEqual([snapshot.snapshot_id]);
    const free = acquireFileLockSync(lockPath, { timeoutMs: 0 });
    expect(free).not.toBeNull();
    if (free) releaseFileLockSync(free);
  });
});