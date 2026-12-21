/**
 * local_worktree provider: a snapshot is an OMC checkpoint (a git shadow commit that holds tracked and untracked
 * files), a branch is a detached git worktree under `.omc/sandboxes/`. Filesystem only: no process state is captured.
 */

import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { existsSync, realpathSync, rmSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { createCheckpoint } from '../checkpoint/index.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { resolveOmcPath } from '../../lib/worktree-paths.js';
import {
  parentHolder,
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
/** Every git call this provider makes is bounded: a checkout hook or a lock wait must not freeze the MCP event loop. */
const GIT_TIMEOUT_MS = 60_000;
const CHECKPOINT_REF_PREFIX = 'refs/omc/checkpoints/';
/** How long a registry update waits for another sandbox command to finish its own. */
const REGISTRY_LOCK_TIMEOUT_MS = 30_000;

/** The repository's own worktree: the only parent a local_worktree snapshot is taken from. */
export const LOCAL_WORKTREE_HANDLE: SandboxHandle = {
  sandbox_id: 'worktree',
  provider_id: 'local_worktree',
};

export interface LocalWorktreeOptions {
  /** Bound for one git call; exposed so a test can prove a stalled checkout hook ends in an error. */
  readonly gitTimeoutMs?: number;
}

/**
 * The repository's common git directory, resolved. Linked worktrees of one repository share it; two submodules have
 * different ones (`.../.git/modules/a` and `.../.git/modules/b`), so their registries must stay apart.
 */
function gitCommonDir(root: string, timeoutMs: number): string {
  const common = git(root, ['rev-parse', '--git-common-dir'], timeoutMs);
  return isAbsolute(common) ? common : resolve(root, common);
}

/**
 * The primary worktree of a repository: linked worktrees share its `.omc/` state and its checkpoint refs, so they must
 * share this registry too. `git worktree list` puts the primary worktree first for a normal repository and for a
 * submodule, so a submodule's own worktree is not collapsed into its superproject.
 */
function primaryWorktree(root: string, timeoutMs: number): string {
  const listing = git(root, ['worktree', 'list', '--porcelain'], timeoutMs);
  const first = listing.split('\n').find((line) => line.startsWith('worktree '));
  return first ? first.slice('worktree '.length) : root;
}

/** The registry of one repository, shared by every linked worktree of it. */
export function registryPathFor(root: string, timeoutMs = GIT_TIMEOUT_MS): string {
  const key = createHash('sha256').update(gitCommonDir(root, timeoutMs)).digest('hex').slice(0, 16);
  return resolveOmcPath(`state/sandbox/registry-${key}.json`, primaryWorktree(root, timeoutMs));
}

/** Whether `path` is strictly below `parent`. */
function isInside(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
}

/** The real path when it exists, following links; undefined for a missing path or a broken link. */
function canonicalPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function git(cwd: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      timeout: timeoutMs,
      windowsHide: true,
    }).trim();
  } catch (error) {
    const detail = String((error as { stderr?: unknown }).stderr ?? '').trim() || (error as Error).message;
    throw new SandboxError('git_failed', `git ${args[0]} failed: ${detail}`);
  }
}

function repoToplevel(cwd: string, timeoutMs: number): string {
  const toplevel = git(cwd, ['rev-parse', '--show-toplevel'], timeoutMs);
  if (!toplevel) throw new SandboxError('git_failed', 'not inside a git repository');
  return toplevel;
}

/** A submodule's working-tree contents are not in the shadow commit; a filesystem snapshot would silently lose them. */
function hasInitializedSubmodule(root: string, timeoutMs: number): boolean {
  let status: string;
  try {
    status = git(root, ['submodule', 'status', '--recursive'], timeoutMs);
  } catch {
    return false;
  }
  return status.split('\n').some((line) => line !== '' && !line.startsWith('-'));
}

/** Total size of the files in a tree, read from the tree listing without checking anything out. */
function treeByteSize(root: string, tree: string, timeoutMs: number): number {
  const listing = git(root, ['ls-tree', '-r', '-l', '-z', tree], timeoutMs);
  let total = 0;
  for (const entry of listing.split('\0')) {
    const match = /^\d+ blob [0-9a-f]+\s+(\d+)\t/.exec(entry);
    if (match) total += Number(match[1]);
  }
  return total;
}

/** Keeps the shadow commit reachable only through holders: deleting its ref is what lets it go. */
function removeShadowRef(root: string, nativeRef: string, timeoutMs: number): void {
  git(root, ['update-ref', '-d', `${CHECKPOINT_REF_PREFIX}${nativeRef}`], timeoutMs);
}

/** Restores the pin when a registry write fails after the ref was deleted, so the persisted holder is still meaningful. */
function restoreShadowRef(root: string, nativeRef: string, timeoutMs: number): void {
  git(root, ['update-ref', `${CHECKPOINT_REF_PREFIX}${nativeRef}`, nativeRef], timeoutMs);
}

/**
 * Removes a branch's worktree and its directory. A worktree already deleted by hand is pruned from git, and a partially
 * created one (a failing checkout hook) is removed from disk even when git no longer knows it.
 */
function removeBranchWorktree(root: string, location: string, timeoutMs: number): void {
  let failure: unknown;
  try {
    if (existsSync(location)) git(root, ['worktree', 'remove', '--force', location], timeoutMs);
    else git(root, ['worktree', 'prune'], timeoutMs);
  } catch (error) {
    failure = error;
  }
  try {
    rmSync(location, { recursive: true, force: true });
  } catch (error) {
    failure ??= error;
  }
  if (failure) {
    try {
      git(root, ['worktree', 'prune'], timeoutMs);
    } catch {
      // The first failure is the one to report.
    }
    throw failure;
  }
}

export function createLocalWorktreeProvider(cwd: string, options: LocalWorktreeOptions = {}): SandboxProvider {
  const timeoutMs = options.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const root = repoToplevel(cwd, timeoutMs);
  // State and checkpoint refs are shared across linked worktrees of one repository; the snapshot itself is taken from
  // this worktree, which is the tree the caller asked to capture. Each worktree holds a snapshot independently.
  const stateRoot = primaryWorktree(root, timeoutMs);
  const registryPath = registryPathFor(root, timeoutMs);
  const sandboxesRoot = resolveOmcPath('sandboxes', stateRoot);
  const ownHolder = parentHolder(createHash('sha256').update(root).digest('hex').slice(0, 16));
  // The sandbox's own files must not enter a snapshot, or a fork would restore them into the branch.
  const ownPaths = [sandboxesRoot, dirname(registryPath)]
    .filter((path) => isInside(root, path))
    .map((path) => relative(root, path).split(sep).join('/'));

  const load = (): SandboxRegistry => readRegistry(registryPath);
  const save = (registry: SandboxRegistry): void => writeRegistry(registryPath, registry);
  /** Runs one read-modify-write of the registry under its lock, so concurrent sandbox commands do not lose updates. */
  const update = <T>(mutate: (registry: SandboxRegistry) => T): T =>
    withFileLockSync(lockPathFor(registryPath), () => mutate(load()), { timeoutMs: REGISTRY_LOCK_TIMEOUT_MS });
  const runGit = (args: readonly string[]): string => git(root, args, timeoutMs);

  return {
    id: 'local_worktree',
    peakTier: 'filesystem_only',

    snapshot(handle: SandboxHandle, request: SnapshotRequest): SandboxSnapshotDescriptor {
      assertSnapshotRequest(handle, request.target_tier, 'filesystem_only');
      if (hasInitializedSubmodule(root, timeoutMs)) {
        throw new SandboxError(
          'fidelity_unavailable',
          'the working tree has an initialized submodule; a filesystem snapshot would capture its commit pointer but not its contents',
        );
      }
      // The checkpoint ref is created under the registry lock. A release of the previous holder of the same commit
      // (same HEAD, tree and commit second) cannot delete the ref between its creation and this holder's registration.
      return update((registry) => {
        const shortId = createCheckpoint(root, `sandbox:${handle.sandbox_id}`, { exclude: ownPaths });
        const nativeRef = runGit(['rev-parse', '--verify', `${shortId}^{commit}`]);
        const gitlinks = runGit(['ls-tree', '-r', shortId])
          .split('\n')
          .filter((entry) => entry.startsWith('160000 '));
        if (gitlinks.length > 0) {
          try {
            removeShadowRef(root, nativeRef, timeoutMs);
          } catch {
            // The checkout ref is not registered; the fidelity error is the one to report.
          }
          throw new SandboxError(
            'fidelity_unavailable',
            'the working tree has an embedded git repository; a filesystem snapshot would capture only its commit pointer, not its contents',
          );
        }
        const tree = runGit(['rev-parse', `${nativeRef}^{tree}`]);
        const descriptor: SandboxSnapshotDescriptor = {
          snapshot_id: shortId,
          parent_sandbox_id: handle.sandbox_id,
          fidelity_tier: 'filesystem_only',
          rootfs_digest: tree,
          byte_size: treeByteSize(root, tree, timeoutMs),
        };
        // An unchanged tree gives the same shadow commit, so the record may already exist with its branch holders.
        const existing = registry.snapshots[nativeRef];
        if (existing) {
          if (!existing.holders.includes(ownHolder)) existing.holders.push(ownHolder);
        } else {
          registry.snapshots[nativeRef] = {
            provider_id: 'local_worktree',
            native_ref: nativeRef,
            descriptor,
            holders: [ownHolder],
          };
        }
        save(registry);
        return descriptor;
      });
    },

    fork(snapshotId: string): SandboxBranchHandle {
      return update((registry) => {
        const found = findSnapshot(registry, snapshotId);
        if (!found) throw new SandboxError('snapshot_not_found', `unknown snapshot "${snapshotId}"`);

        const branchIsolationId = randomBytes(6).toString('hex');
        const location = join(sandboxesRoot, branchIsolationId);
        const achieved = 'filesystem_only' as const;
        const snapshot_id = found.record.descriptor.snapshot_id;
        try {
          runGit(['worktree', 'add', '--detach', location, found.ref]);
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
          // A failing checkout hook leaves a populated directory git may still know: remove both before reporting.
          try {
            removeBranchWorktree(root, location, timeoutMs);
          } catch {
            // The creation or save error is the one to report.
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
        // The location comes from the registry file: never remove a path outside this branch's own sandbox directory,
        // and follow a link before deciding, so a symlink cannot redirect the removal.
        const target = canonicalPath(branch.location);
        if (target === undefined) {
          removeBranchWorktree(root, branch.location, timeoutMs);
        } else {
          const sandboxesReal = canonicalPath(sandboxesRoot);
          const inside = sandboxesReal !== undefined && dirname(target) === sandboxesReal && basename(target) === branchIsolationId;
          if (!inside) {
            throw new SandboxError(
              'unsafe_branch_location',
              `branch ${branchIsolationId} is recorded at ${branch.location}, which does not resolve to its own directory under ${sandboxesRoot}; not removing it`,
            );
          }
          removeBranchWorktree(root, target, timeoutMs);
        }
        delete registry.branches[branchIsolationId];
        const gone = dropHolder(registry, branch.snapshot_ref, branchHolder(branchIsolationId));
        // Delete the ref before persisting the holder removal: if git refuses, the registry still records the holder and
        // a retry can finish the cleanup.
        if (gone) removeShadowRef(root, gone.native_ref, timeoutMs);
        try {
          save(registry);
        } catch (error) {
          if (gone) {
            try {
              restoreShadowRef(root, gone.native_ref, timeoutMs);
            } catch {
              // The registry write error is the one to report.
            }
          }
          throw error;
        }
        return true;
      });
    },

    release(snapshotId: string): boolean {
      return update((registry) => {
        const found = findSnapshot(registry, snapshotId);
        if (!found?.record.holders.includes(ownHolder)) return false;
        const gone = dropHolder(registry, found.ref, ownHolder);
        if (gone) removeShadowRef(root, gone.native_ref, timeoutMs);
        try {
          save(registry);
        } catch (error) {
          if (gone) {
            try {
              restoreShadowRef(root, gone.native_ref, timeoutMs);
            } catch {
              // The registry write error is the one to report.
            }
          }
          throw error;
        }
        return true;
      });
    },

    list(): SandboxListing {
      return listProvider(load(), 'local_worktree');
    },
  };
}