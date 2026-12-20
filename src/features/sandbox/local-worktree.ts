/**
 * local_worktree provider: a snapshot is an OMC checkpoint (a git shadow commit that holds tracked and untracked
 * files), a branch is a detached git worktree under `.omc/sandboxes/`. Filesystem only: no process state is captured.
 */

import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { existsSync, lstatSync, realpathSync, rmSync } from 'fs';
import { dirname, basename, isAbsolute, join, relative, sep } from 'path';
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
/** How long a registry update waits for another sandbox command to finish its own. */
const REGISTRY_LOCK_TIMEOUT_MS = 30_000;

/** The repository's own worktree: the only parent a local_worktree snapshot is taken from. */
export const LOCAL_WORKTREE_HANDLE: SandboxHandle = {
  sandbox_id: 'worktree',
  provider_id: 'local_worktree',
};

/**
 * The key of a sandbox registry: a digest of the worktree's toplevel. Sub-repositories that share a workspace `.omc/`
 * each get their own, so one never lists, resolves or removes another's snapshots and branches.
 */
export function registryKeyFor(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 16);
}

/** The registry of one repository. */
export function registryPathFor(root: string): string {
  return resolveOmcPath(`state/sandbox/registry-${registryKeyFor(root)}.json`, root);
}

/**
 * The refs that keep one worktree's snapshots reachable. Every worktree names its own namespace: linked worktrees of
 * one repository share an object database, so an unchanged tree snapshotted at the same timestamp is the same shadow
 * commit in both, and a ref under a shared name would let one worktree's release delete the commit the other holds.
 */
function retentionRefPrefix(registryKey: string): string {
  return `refs/omc/sandboxes/${registryKey}/`;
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

/** Keeps a snapshot's shadow commit reachable only through holders: deleting its ref is what lets it go. */
function removeShadowRef(root: string, refPrefix: string, nativeRef: string): void {
  git(root, ['update-ref', '-d', `${refPrefix}${nativeRef}`]);
}

/** Removes a branch's worktree and its directory. A worktree already deleted by hand is pruned from git. */
function removeBranchWorktree(root: string, location: string): void {
  if (existsSync(location)) git(root, ['worktree', 'remove', '--force', location]);
  else git(root, ['worktree', 'prune']);
  rmSync(location, { recursive: true, force: true });
}

/**
 * The registry file is a file on disk that anything may edit, so a location it names is checked before it is removed.
 * `git worktree remove --force` follows a link at the location and deletes its target, so a location that is a symlink,
 * or that resolves anywhere but its own entry under the sandboxes directory, is refused rather than passed to git.
 */
function assertRemovableBranchLocation(
  sandboxesRoot: string,
  branchIsolationId: string,
  location: string,
): void {
  const unsafe = (detail: string): SandboxError =>
    new SandboxError('unsafe_branch_location', `branch ${branchIsolationId} is recorded at ${location}, ${detail}; not removing it`);
  if (!isInside(sandboxesRoot, location)) throw unsafe(`outside ${sandboxesRoot}`);
  // A location deleted by hand has nothing to remove or resolve; git only prunes its stale entry.
  const stats = lstatSync(location, { throwIfNoEntry: false });
  if (!stats) return;
  if (stats.isSymbolicLink()) throw unsafe('which is a symlink');
  let realLocation: string;
  let realRoot: string;
  try {
    realLocation = realpathSync(location);
    realRoot = realpathSync(sandboxesRoot);
  } catch (error) {
    throw unsafe(`which cannot be resolved (${(error as Error).message})`);
  }
  // A junction on Windows is no symlink to lstat, so the resolved path is what decides: the location must resolve to
  // its own entry under the resolved sandboxes directory and nowhere else.
  if (realLocation !== join(realRoot, basename(location))) {
    throw unsafe(`which resolves to ${realLocation}, not to its own entry under ${realRoot}`);
  }
}

export function createLocalWorktreeProvider(cwd: string): SandboxProvider {
  const root = repoToplevel(cwd);
  const registryKey = registryKeyFor(root);
  const registryPath = registryPathFor(root);
  const refPrefix = retentionRefPrefix(registryKey);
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
      // The checkpoint and the registry entry that holds it are made under the registry lock. An unchanged tree gives
      // the same shadow commit, so a release that ran between the two could delete that very ref, and the update would
      // then register a snapshot whose commit no longer exists.
      return update((registry) => {
        const shortId = createCheckpoint(root, `sandbox:${handle.sandbox_id}`, { exclude: ownPaths, refPrefix });
        const nativeRef = git(root, ['rev-parse', '--verify', `${shortId}^{commit}`]);
        const tree = git(root, ['rev-parse', `${nativeRef}^{tree}`]);
        const descriptor: SandboxSnapshotDescriptor = {
          snapshot_id: shortId,
          parent_sandbox_id: handle.sandbox_id,
          fidelity_tier: 'filesystem_only',
          rootfs_digest: tree,
          byte_size: treeByteSize(root, tree),
        };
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
          // The add is inside the try too: a `post-checkout` hook that fails leaves the worktree registered and
          // populated while `git worktree add` exits nonzero, and nothing else would ever remove that checkout.
          git(root, ['worktree', 'add', '--detach', location, found.ref]);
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
            // The add or the save error is the one to report.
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
        // The location comes from the registry file: never remove a path outside the sandboxes directory, and never
        // follow a symlink out of it.
        assertRemovableBranchLocation(sandboxesRoot, branchIsolationId, branch.location);
        removeBranchWorktree(root, branch.location);
        delete registry.branches[branchIsolationId];
        const gone = dropHolder(registry, branch.snapshot_ref, branchHolder(branchIsolationId));
        save(registry);
        if (gone) removeShadowRef(root, refPrefix, gone.native_ref);
        return true;
      });
    },

    release(snapshotId: string): boolean {
      return update((registry) => {
        const found = findSnapshot(registry, snapshotId);
        if (!found?.record.holders.includes(PARENT_HOLDER)) return false;
        const gone = dropHolder(registry, found.ref, PARENT_HOLDER);
        save(registry);
        if (gone) removeShadowRef(root, refPrefix, gone.native_ref);
        return true;
      });
    },

    list(): SandboxListing {
      return listProvider(load(), 'local_worktree');
    },
  };
}
