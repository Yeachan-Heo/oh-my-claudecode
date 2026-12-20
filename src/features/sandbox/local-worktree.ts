/**
 * local_worktree provider: a snapshot is an OMC checkpoint (a git shadow commit that holds tracked and untracked
 * files), a branch is a detached git worktree under `.omc/sandboxes/`. Filesystem only: no process state is captured.
 */

import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { existsSync, rmSync } from 'fs';
import { dirname, isAbsolute, join, relative, sep } from 'path';
import { createCheckpoint } from '../checkpoint/index.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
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
/** How long a registry update waits for another sandbox command to finish its own. */
const REGISTRY_LOCK_TIMEOUT_MS = 30_000;

/** The repository's own worktree: the only parent a local_worktree snapshot is taken from. */
export const LOCAL_WORKTREE_HANDLE: SandboxHandle = {
  sandbox_id: 'worktree',
  provider_id: 'local_worktree',
};

/**
 * The registry of one repository. Sub-repositories that share a workspace `.omc/` each keep their own, so one never
 * lists, resolves or removes another's snapshots and branches.
 */
export function registryPathFor(root: string): string {
  const key = createHash('sha256').update(root).digest('hex').slice(0, 16);
  return resolveOmcPath(`state/sandbox/registry-${key}.json`, root);
}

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

/**
 * Submodules whose worktree holds content a shadow commit cannot capture. A snapshot records a submodule as its
 * gitlink only, so modified tracked files or untracked files inside it would be missing from a fork.
 */
function dirtySubmodules(root: string): string[] {
  // porcelain v2 marks a submodule with S<c><m><u>: c is a different checked-out commit (the gitlink records it, so
  // it is reproducible), m is modified tracked content and u is untracked content (neither is).
  const status = git(root, ['status', '--porcelain=v2', '-z', '--ignore-submodules=none']);
  const dirty: string[] = [];
  for (const record of status.split('\0')) {
    if (!record.startsWith('1 ')) continue;
    // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
    const fields = record.split(' ');
    const sub = fields[2] ?? '';
    if (sub.length !== 4 || !sub.startsWith('S')) continue;
    if (sub[2] !== '.' || sub[3] !== '.') dirty.push(fields.slice(8).join(' '));
  }
  return dirty;
}

/** Keeps the shadow commit reachable only through holders: deleting its ref is what lets it go. */
function removeShadowRef(root: string, nativeRef: string): void {
  git(root, ['update-ref', '-d', `${CHECKPOINT_REF_PREFIX}${nativeRef}`]);
}

/** Removes a branch's worktree and its directory. A worktree already deleted by hand is pruned from git. */
function removeBranchWorktree(root: string, location: string): void {
  if (existsSync(location)) git(root, ['worktree', 'remove', '--force', location]);
  else git(root, ['worktree', 'prune']);
  rmSync(location, { recursive: true, force: true });
}

export function createLocalWorktreeProvider(cwd: string): SandboxProvider {
  const root = repoToplevel(cwd);
  const registryPath = registryPathFor(root);
  const sandboxesRoot = resolveOmcPath('sandboxes', root);
  // The sandbox's own files must not enter a snapshot, or a fork would restore them into the branch.
  const ownPaths = [sandboxesRoot, dirname(registryPath)]
    .filter((path) => isInside(root, path))
    .map((path) => relative(root, path).split(sep).join('/'));

  const load = (): SandboxRegistry => readRegistry(registryPath);
  const save = (registry: SandboxRegistry): void => writeRegistry(registryPath, registry);
  /** Runs one read-modify-write of the registry under its lock, so concurrent sandbox commands do not lose updates. */
  const update = <T>(mutate: (registry: SandboxRegistry) => T): T =>
    withFileLockSync(lockPathFor(registryPath), () => mutate(load()), { timeoutMs: REGISTRY_LOCK_TIMEOUT_MS });

  return {
    id: 'local_worktree',
    peakTier: 'filesystem_only',

    snapshot(handle: SandboxHandle, request: SnapshotRequest): SandboxSnapshotDescriptor {
      assertSnapshotRequest(handle, request.target_tier, 'filesystem_only');
      const dirty = dirtySubmodules(root);
      if (dirty.length > 0) {
        throw new SandboxError(
          'dirty_submodule',
          `submodule worktree has changes a snapshot cannot capture: ${dirty.join(', ')}; commit or stash them, then snapshot again`,
        );
      }
      const shortId = createCheckpoint(root, `sandbox:${handle.sandbox_id}`, { exclude: ownPaths });
      const nativeRef = git(root, ['rev-parse', '--verify', `${shortId}^{commit}`]);
      const tree = git(root, ['rev-parse', `${nativeRef}^{tree}`]);
      const descriptor: SandboxSnapshotDescriptor = {
        snapshot_id: shortId,
        parent_sandbox_id: handle.sandbox_id,
        fidelity_tier: 'filesystem_only',
        rootfs_digest: tree,
        byte_size: treeByteSize(root, tree),
      };
      update((registry) => {
        // An unchanged tree gives the same shadow commit, so the record may already exist with its branch holders.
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
      });
      return descriptor;
    },

    fork(snapshotId: string): SandboxBranchHandle {
      return update((registry) => {
        const found = findSnapshot(registry, snapshotId);
        if (!found) throw new SandboxError('snapshot_not_found', `unknown snapshot "${snapshotId}"`);

        const branchIsolationId = randomBytes(6).toString('hex');
        const location = join(sandboxesRoot, branchIsolationId);
        git(root, ['worktree', 'add', '--detach', location, found.ref]);

        const achieved = 'filesystem_only' as const;
        const snapshot_id = found.record.descriptor.snapshot_id;
        try {
          found.record.holders.push(branchHolder(branchIsolationId));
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
        } catch (error) {
          // The branch never reached the registry, so nothing else would ever remove its worktree.
          try {
            removeBranchWorktree(root, location);
          } catch {
            // The save error is the one to report.
          }
          throw error;
        }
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

    destroy(branchIsolationId: string): boolean {
      return update((registry) => {
        // hasOwn: an id such as `__proto__` must not resolve to an inherited property.
        const branch = Object.hasOwn(registry.branches, branchIsolationId) ? registry.branches[branchIsolationId] : undefined;
        if (!branch) return false;
        // The location comes from the registry file: never remove a path outside the sandboxes directory.
        if (!isInside(sandboxesRoot, branch.location)) {
          throw new SandboxError('unsafe_branch_location', `branch ${branchIsolationId} is recorded at ${branch.location}, outside ${sandboxesRoot}; not removing it`);
        }
        removeBranchWorktree(root, branch.location);
        delete registry.branches[branchIsolationId];
        const gone = dropHolder(registry, branch.snapshot_ref, branchHolder(branchIsolationId));
        save(registry);
        if (gone) removeShadowRef(root, gone.native_ref);
        return true;
      });
    },

    release(snapshotId: string): boolean {
      return update((registry) => {
        const found = findSnapshot(registry, snapshotId);
        if (!found?.record.holders.includes(PARENT_HOLDER)) return false;
        const gone = dropHolder(registry, found.ref, PARENT_HOLDER);
        save(registry);
        if (gone) removeShadowRef(root, gone.native_ref);
        return true;
      });
    },

    list(): SandboxListing {
      return listProvider(load(), 'local_worktree');
    },
  };
}
