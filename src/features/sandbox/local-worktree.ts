/**
 * local_worktree provider: a snapshot is an OMC checkpoint (a git shadow commit that holds tracked and untracked
 * files), a branch is a detached git worktree under `.omc/sandboxes/`. Filesystem only: no process state is captured.
 */

import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { existsSync, realpathSync, rmSync } from 'fs';
import { isAbsolute, join, relative, sep } from 'path';
import { createCheckpoint } from '../checkpoint/index.js';
import { withFileLockSync } from '../../lib/file-lock.js';
import { resolveOmcPath } from '../../lib/worktree-paths.js';
import {
  PARENT_HOLDER,
  branchHolder,
  dropHolder,
  findSnapshot,
  listProvider,
  readRegistry,
  writeRegistry,
  type SandboxRegistry,
} from './registry.js';
import {
  SandboxError,
  assertSnapshotRequest,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxSnapshotDescriptor,
  type SandboxBranchHandle,
  type SandboxListing,
  type SnapshotRequest,
} from './spi.js';

const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;
const CHECKPOINT_REF_PREFIX = 'refs/omc/checkpoints/';
const REGISTRY_LOCK_TIMEOUT_MS = 10_000;

/** The repository's own worktree: the only parent a local_worktree snapshot is taken from. */
export const LOCAL_WORKTREE_HANDLE: SandboxHandle = {
  sandbox_id: 'worktree',
  provider_id: 'local_worktree',
};

/** Whether `path` is strictly below `parent`. */
function isInside(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
}

function git(cwd: string, args: readonly string[]): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER_BYTES, windowsHide: true }).trim();
  } catch (error) {
    const detail = String((error as { stderr?: unknown }).stderr ?? '').trim() || (error as Error).message;
    throw new SandboxError('git_failed', `git ${args[0]} failed: ${detail}`);
  }
}

function repoToplevel(cwd: string): string {
  const toplevel = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!toplevel) throw new SandboxError('git_failed', 'not inside a git repository');
  return toplevel;
}

/** Total size of the files in a tree, read from the tree listing without checking anything out. */
function treeByteSize(root: string, tree: string): number {
  const listing = git(root, ['ls-tree', '-r', '-l', '-z', tree]);
  let total = 0;
  for (const entry of listing.split('\0')) {
    const match = /^\d+ blob [0-9a-f]+\s+(\d+)\t/.exec(entry);
    if (match) total += Number(match[1]);
  }
  return total;
}

/** Keeps the shadow commit reachable only through holders: deleting its ref is what lets it go. */
function removeShadowRef(root: string, nativeRef: string): void {
  git(root, ['update-ref', '-d', `${CHECKPOINT_REF_PREFIX}${nativeRef}`]);
}

/** Each repository has its own registry, even when sibling repositories share one `.omc/` workspace root. */
export function localWorktreeRegistryPath(repoRoot: string): string {
  const canonical = realpathSync(repoRoot);
  const id = createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  return resolveOmcPath(`state/sandbox/registry-${id}.json`, repoRoot);
}

export function createLocalWorktreeProvider(cwd: string): SandboxProvider {
  const root = repoToplevel(cwd);
  const registryPath = localWorktreeRegistryPath(root);
  const sandboxesRoot = resolveOmcPath('sandboxes', root);
  // The lock lives in the git directory so taking it does not add a file to the worktree being snapshotted.
  const registryLockPath = join(git(root, ['rev-parse', '--absolute-git-dir']), 'omc-sandbox-registry.lock');

  const load = (): SandboxRegistry => readRegistry(registryPath);
  const save = (registry: SandboxRegistry): void => writeRegistry(registryPath, registry);
  // Each registry read-change-write runs under one lock, so two processes cannot overwrite each other's holders.
  const locked = <T>(change: () => T): T =>
    withFileLockSync(registryLockPath, change, { timeoutMs: REGISTRY_LOCK_TIMEOUT_MS });

  return {
    id: 'local_worktree',
    peakTier: 'filesystem_only',

    snapshot(handle: SandboxHandle, request: SnapshotRequest): SandboxSnapshotDescriptor {
      assertSnapshotRequest(handle, request.target_tier, 'filesystem_only');
      // Creating the checkpoint ref and registering its holder share the registry lock, so a concurrent release or
      // destroy cannot remove a ref this snapshot acknowledged.
      return locked(() => {
        const shortId = createCheckpoint(root, `sandbox:${handle.sandbox_id}`);
        const nativeRef = git(root, ['rev-parse', '--verify', `${shortId}^{commit}`]);
        const tree = git(root, ['rev-parse', `${nativeRef}^{tree}`]);
        const descriptor: SandboxSnapshotDescriptor = {
          snapshot_id: shortId,
          parent_sandbox_id: handle.sandbox_id,
          fidelity_tier: 'filesystem_only',
          rootfs_digest: tree,
          byte_size: treeByteSize(root, tree),
        };
        const registry = load();
        // The same tree taken again in the same second is the same commit: keep the holders already recorded.
        const existing = registry.snapshots[nativeRef];
        if (existing) {
          if (!existing.holders.includes(PARENT_HOLDER)) existing.holders.push(PARENT_HOLDER);
        } else {
          registry.snapshots[nativeRef] = {
            provider_id: 'local_worktree',
            native_ref: nativeRef,
            descriptor,
            holders: [PARENT_HOLDER],
          };
        }
        save(registry);
        return descriptor;
      });
    },

    fork(snapshotId: string): SandboxBranchHandle {
      return locked(() => {
        const registry = load();
        const found = findSnapshot(registry, snapshotId);
        if (!found) throw new SandboxError('snapshot_not_found', `unknown snapshot "${snapshotId}" (see: omc sandbox list)`);

        const branchIsolationId = randomBytes(6).toString('hex');
        const location = join(sandboxesRoot, branchIsolationId);
        git(root, ['worktree', 'add', '--detach', location, found.ref]);

        const achieved = 'filesystem_only' as const;
        found.record.holders.push(branchHolder(branchIsolationId));
        const snapshot_id = found.record.descriptor.snapshot_id;
        registry.branches[branchIsolationId] = {
          provider_id: 'local_worktree',
          branch_isolation_id: branchIsolationId,
          snapshot_id,
          snapshot_ref: found.ref,
          location,
          egress_policy_id: null,
          achieved_fidelity: achieved,
        };
        save(registry);
        return {
          branch_isolation_id: branchIsolationId,
          snapshot_id,
          provider_id: 'local_worktree',
          location,
          egress_policy_id: null,
          achieved_fidelity: achieved,
        };
      });
    },

    destroy(branchIsolationId: string): void {
      locked(() => {
        const registry = load();
        const branch = registry.branches[branchIsolationId];
        if (!branch) return;
        // The location comes from the registry file: never remove a path outside the sandboxes directory.
        if (!isInside(sandboxesRoot, branch.location)) {
          throw new SandboxError('unsafe_branch_location', `branch ${branchIsolationId} is recorded at ${branch.location}, outside ${sandboxesRoot}; not removing it`);
        }
        if (existsSync(branch.location)) {
          git(root, ['worktree', 'remove', '--force', branch.location]);
        } else {
          git(root, ['worktree', 'prune']);
        }
        rmSync(branch.location, { recursive: true, force: true });
        delete registry.branches[branchIsolationId];
        const gone = dropHolder(registry, branch.snapshot_ref, branchHolder(branchIsolationId));
        save(registry);
        if (gone) removeShadowRef(root, gone.native_ref);
      });
    },

    release(snapshotId: string): void {
      locked(() => {
        const registry = load();
        const found = findSnapshot(registry, snapshotId);
        if (!found) return;
        const gone = dropHolder(registry, found.ref, PARENT_HOLDER);
        save(registry);
        if (gone) removeShadowRef(root, gone.native_ref);
      });
    },

    list(): SandboxListing {
      return listProvider(load(), 'local_worktree');
    },
  };
}
