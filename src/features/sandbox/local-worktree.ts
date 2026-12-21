/**
 * local_worktree provider: a snapshot is an OMC checkpoint (a git shadow commit that holds tracked and untracked
 * files), a branch is a detached git worktree under `.omc/sandboxes/`. Filesystem only: no process state is captured.
 */

import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'path';
import { createCheckpoint } from '../checkpoint/index.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getProjectOmcDir, resolveOmcPath } from '../../lib/worktree-paths.js';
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
/** Bound on one git call: a checkout hook that blocks must fail the sandbox command, not stall the server. */
const GIT_TIMEOUT_MS = 60_000;
const CHECKPOINT_REF_PREFIX = 'refs/omc/sandbox-checkpoints/';
/**
 * How long a registry update waits for another sandbox command to finish its own. A snapshot creates its shadow
 * commit under the lock, so the wait must cover one whole snapshot.
 */
const REGISTRY_LOCK_TIMEOUT_MS = 180_000;

/** The repository's own worktree: the only parent a local_worktree snapshot is taken from. */
export const LOCAL_WORKTREE_HANDLE: SandboxHandle = {
  sandbox_id: 'worktree',
  provider_id: 'local_worktree',
};

/** A stable key of one worktree: registry files and shadow commits of linked worktrees must not collide. */
function worktreeKey(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 16);
}

/**
 * The registry of one repository. Sub-repositories that share a workspace `.omc/` each keep their own, so one never
 * lists, resolves or removes another's snapshots and branches.
 */
export function registryPathFor(root: string): string {
  return resolveOmcPath(`state/sandbox/registry-${worktreeKey(root)}.json`, root);
}

/** Whether `path` is strictly below `parent`. */
function isInside(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
}

/**
 * Resolves a path to its physical form even when it does not exist: the deepest existing ancestor is resolved with
 * realpath and the missing components are appended, so a path through a symlinked state directory compares in the
 * same namespace as the sandbox root.
 */
function resolveThroughExisting(path: string): string {
  const missing: string[] = [];
  let current = path;
  while (!existsSync(current)) {
    missing.unshift(basename(current));
    const parent = dirname(current);
    if (parent === current) return path;
    current = parent;
  }
  return join(realpathSync(current), ...missing);
}

/**
 * Whether `path` is strictly below `parent` once symlinks are resolved. A path that does not exist is resolved through
 * its nearest existing ancestor, so a missing branch under a symlinked state directory still compares correctly.
 */
function isInsideResolved(parent: string, path: string): boolean {
  let resolvedParent = parent;
  try {
    resolvedParent = realpathSync(parent);
  } catch {
    // No parent directory: nothing below it can exist, so the lexical form decides.
  }
  return isInside(resolvedParent, resolveThroughExisting(path));
}

function git(cwd: string, args: readonly string[], timeoutMs?: number, input?: Buffer): string {
  const options: SpawnSyncOptionsWithStringEncoding & { detached: boolean } = {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    timeout: timeoutMs,
    input,
    // A new process group lets a timed-out git take its checkout hooks with it instead of leaving them running.
    detached: process.platform !== 'win32',
    windowsHide: true,
  };
  const result = spawnSync('git', args, options);
  const failure = result.error as { code?: unknown; message?: unknown } | undefined;
  const timedOut = failure?.code === 'ETIMEDOUT' || result.signal != null;
  if (timedOut && process.platform !== 'win32' && result.pid) {
    try {
      process.kill(-result.pid, 'SIGKILL');
    } catch {
      // The group is already gone.
    }
  }
  if (failure || result.status !== 0) {
    const detail = String(result.stderr ?? '').trim() || String(failure?.message ?? '');
    const reason = timedOut ? `timed out after ${timeoutMs} ms` : detail;
    throw new SandboxError('git_failed', `git ${args[0]} failed: ${reason}`);
  }
  return (result.stdout ?? '').trim();
}

function repoToplevel(cwd: string, timeoutMs?: number): string {
  const toplevel = git(cwd, ['rev-parse', '--show-toplevel'], timeoutMs);
  if (!toplevel) throw new SandboxError('git_failed', 'not inside a git repository');
  return toplevel;
}

/** Total size of the files in a tree, read from the tree listing without checking anything out. */
function treeByteSize(root: string, tree: string, timeoutMs?: number): number {
  const listing = git(root, ['ls-tree', '-r', '-l', '-z', tree], timeoutMs);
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
function dirtySubmodules(root: string, excludes: readonly string[], timeoutMs?: number): string[] {
  // porcelain v2 marks a submodule with S<c><m><u>: c is a different checked-out commit (the gitlink records it, so
  // it is reproducible), m is modified tracked content and u is untracked content (neither is).
  const status = git(root, ['status', '--porcelain=v2', '-z', '--ignore-submodules=none', '--no-renames'], timeoutMs);
  const dirty: string[] = [];
  for (const record of status.split('\0')) {
    if (!record.startsWith('1 ')) continue;
    // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
    const fields = record.split(' ');
    const sub = fields[2] ?? '';
    if (sub.length !== 4 || !sub.startsWith('S')) continue;
    if (sub[2] !== '.' || sub[3] !== '.') {
      const path = fields.slice(8).join(' ');
      // The provider's own checkouts are excluded from snapshots, so their state is not a dirty submodule.
      if (!excludes.some((exclude) => path === exclude || path.startsWith(`${exclude}/`))) dirty.push(path);
    }
  }
  return dirty;
}

/**
 * Initialized submodules whose checked-out commit no `origin` remote-tracking ref contains. A fork initializes a
 * submodule from its configured remote (origin), so a commit that only a secondary remote has cannot be fetched there.
 */
function unpublishedSubmodules(root: string, excludes: readonly string[], timeoutMs?: number): string[] {
  // A managed checkout staged as a gitlink has no .gitmodules mapping, which makes an unscoped submodule status
  // fail; the exclude pathspec keeps those provider-owned paths out of the preflight.
  const args = ['submodule', 'status', '--recursive'];
  if (excludes.length > 0) args.push('--', '.', ...excludes.map((path) => `:(exclude)${path}`));
  const listing = git(root, args, timeoutMs);
  const unpublished: string[] = [];
  for (const line of listing.split('\n')) {
    // "[ +U-]<sha> <path> (<describe>)" for a submodule; a leading '-' means uninitialized. The marker may be
    // missing from the first record because git() trims the listing, so it is optional.
    const match = /^([ +U-]?)([0-9a-f]+) (.+?)(?: \([^)]*\))?$/.exec(line);
    if (!match) continue;
    const [, marker, sha, path] = match;
    if (marker === '-') continue;
    const refs = git(
      root,
      ['-C', join(root, path), 'for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/remotes/origin/'],
      timeoutMs,
    );
    if (!refs) unpublished.push(path);
  }
  return unpublished;
}

/** Mapped submodule paths from .gitmodules; empty when the file or key is absent. */
function mappedSubmodulePaths(root: string, timeoutMs?: number): string[] {
  try {
    return git(root, ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], timeoutMs)
      .split('\n')
      .map((line) => line.replace(/^\S+\s+/, ''))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Gitlinks in a snapshot tree with no .gitmodules mapping. A fork restores a submodule from its remote, so a gitlink
 * without a mapping (an untracked embedded clone, at any depth) cannot be restored.
 */
function unmappedGitlinks(root: string, ref: string, excludes: readonly string[], timeoutMs?: number): string[] {
  const mapped = new Set(mappedSubmodulePaths(root, timeoutMs));
  const listing = git(root, ['ls-tree', '-r', '-z', ref], timeoutMs);
  const unmapped: string[] = [];
  for (const record of listing.split('\0')) {
    const match = /^160000 commit [0-9a-f]+\t(.+)$/.exec(record);
    if (!match) continue;
    const path = match[1]!;
    if (mapped.has(path)) continue;
    if (excludes.some((exclude) => path === exclude || path.startsWith(`${exclude}/`))) continue;
    unmapped.push(path);
  }
  return unmapped;
}

interface CapturedSubmoduleProblem {
  readonly path: string;
  readonly reason: 'dirty' | 'unpublished';
}

/**
 * Checks every mapped gitlink captured in the tree against its initialized worktree. The real-index preflights miss a
 * submodule that staging re-adds (for example after `git rm --cached`), so the captured tree is inspected directly.
 */
function capturedSubmoduleProblems(
  root: string,
  ref: string,
  excludes: readonly string[],
  timeoutMs?: number,
): CapturedSubmoduleProblem[] {
  const mapped = new Set(mappedSubmodulePaths(root, timeoutMs));
  const listing = git(root, ['ls-tree', '-r', '-z', ref], timeoutMs);
  const problems: CapturedSubmoduleProblem[] = [];
  for (const record of listing.split('\0')) {
    const match = /^160000 commit [0-9a-f]+\t(.+)$/.exec(record);
    if (!match) continue;
    const path = match[1]!;
    if (!mapped.has(path)) continue;
    if (excludes.some((exclude) => path === exclude || path.startsWith(`${exclude}/`))) continue;
    const location = join(root, path);
    if (!existsSync(join(location, '.git'))) continue;
    const status = git(location, ['status', '--porcelain=v2', '-z', '--ignore-submodules=none'], timeoutMs);
    if (status) {
      problems.push({ path, reason: 'dirty' });
      continue;
    }
    const sha = git(location, ['rev-parse', 'HEAD'], timeoutMs);
    const refs = git(location, ['for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/remotes/origin/'], timeoutMs);
    if (!refs) problems.push({ path, reason: 'unpublished' });
  }
  return problems;
}

/** Keeps the shadow commit reachable only through holders: deleting its ref is what lets it go. */
function removeShadowRef(root: string, nativeRef: string, timeoutMs?: number): void {
  git(root, ['update-ref', '-d', `${CHECKPOINT_REF_PREFIX}${nativeRef}`], timeoutMs);
}

/** Puts a shadow ref back after a registry save failed, so the record still on disk keeps its object. */
function restoreShadowRef(root: string, nativeRef: string, timeoutMs?: number): void {
  git(root, ['update-ref', `${CHECKPOINT_REF_PREFIX}${nativeRef}`, nativeRef], timeoutMs);
}

/** True when the worktree is a sparse checkout: a new worktree would leave captured files outside its cone out. */
function isSparseCheckout(root: string, timeoutMs?: number): boolean {
  try {
    return git(root, ['config', '--get', '--bool', 'core.sparseCheckout'], timeoutMs) === 'true';
  } catch {
    return false;
  }
}

/** Worktrees registered strictly below `parent`: removing the parent directory would delete their files too. */
function descendantWorktrees(root: string, parent: string, timeoutMs?: number): string[] {
  const listing = git(root, ['worktree', 'list', '--porcelain'], timeoutMs);
  return listing
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .filter((path) => isInsideResolved(parent, path));
}

/** Registries inside a branch's own state that still hold snapshots: deleting the branch would strand their refs. */
function nestedSnapshotRegistries(location: string): string[] {
  const stateDir = join(getProjectOmcDir(location), 'state', 'sandbox');
  if (!existsSync(stateDir)) return [];
  // An outward symlink points at the parent's state, which deleting the branch does not touch.
  if (!isInsideResolved(location, stateDir)) return [];
  const held: string[] = [];
  for (const name of readdirSync(stateDir)) {
    if (!name.startsWith('registry-') || !name.endsWith('.json')) continue;
    try {
      const registry = JSON.parse(readFileSync(join(stateDir, name), 'utf8')) as { snapshots?: Record<string, unknown> };
      if (!registry.snapshots || Object.keys(registry.snapshots).length > 0) held.push(name);
    } catch {
      // An unreadable registry may hold a snapshot, so treat it as occupied.
      held.push(name);
    }
  }
  return held;
}

/**
 * Enables per-worktree config, moving `core.bare` and `core.worktree` out of the shared config first. Without the
 * move, enabling the extension applies those settings to every linked worktree and can make them appear bare.
 */
function enableWorktreeConfig(root: string, timeoutMs?: number): void {
  const shared = (key: string): string | undefined => {
    try {
      return git(root, ['config', '--local', '--get', key], timeoutMs);
    } catch {
      return undefined;
    }
  };
  const settings = [
    ['core.bare', shared('core.bare')],
    ['core.worktree', shared('core.worktree')],
  ] as const;
  // A shared core.bare or core.worktree describes the main worktree, which may not be this linked one, so the
  // migrated value goes to the main worktree's config.
  const main =
    git(root, ['worktree', 'list', '--porcelain'], timeoutMs)
      .split('\n')
      .find((line) => line.startsWith('worktree '))
      ?.slice('worktree '.length) ?? root;
  const wasWorktreeConfig = shared('extensions.worktreeConfig') === 'true';
  // An active per-worktree config already holds the authoritative overrides; migrating shared values over them
  // would change the repository's behavior.
  if (wasWorktreeConfig) return;
  git(root, ['config', 'extensions.worktreeConfig', 'true'], timeoutMs);
  const migrated: Array<readonly [string, string]> = [];
  try {
    for (const [key, value] of settings) {
      if (value === undefined) continue;
      git(main, ['config', '--worktree', key, value], timeoutMs);
      migrated.push([key, value]);
      git(root, ['config', '--local', '--unset', key], timeoutMs);
    }
  } catch (error) {
    // A failed migration must leave the shared settings usable: restore each moved value and drop the extension
    // again when this call enabled it.
    for (const [key, value] of migrated) {
      try {
        git(root, ['config', '--local', '--replace-all', key, value], timeoutMs);
      } catch {
        // Keep rolling back the other setting.
      }
      try {
        git(main, ['config', '--worktree', '--unset', key], timeoutMs);
      } catch {
        // Keep rolling back the other setting.
      }
    }
    if (!wasWorktreeConfig) {
      try {
        git(root, ['config', '--local', '--unset', 'extensions.worktreeConfig'], timeoutMs);
      } catch {
        // The original failure is the one to report.
      }
    }
    throw error;
  }
}

/**
 * Fills a fork with every path the snapshot holds. A sparse checkout would otherwise leave files outside its cone
 * out of the branch, and their skip-worktree bits would hide later edits, so those bits are cleared too.
 */
function materializeWorktree(root: string, location: string, ref: string, timeoutMs?: number): void {
  // Per-worktree config turns sparsity off for the fork without changing the parent; a sparse fork would silently
  // ignore edits to the files materialized below.
  enableWorktreeConfig(root, timeoutMs);
  git(location, ['config', '--worktree', 'core.sparseCheckout', 'false'], timeoutMs);
  git(location, ['restore', '--ignore-skip-worktree-bits', '--source', ref, '--worktree', '--', '.'], timeoutMs);
  const skipWorktree = git(location, ['ls-files', '-v', '-z'], timeoutMs)
    .split('\0')
    .filter((record) => record.startsWith('S '))
    .map((record) => record.slice(2));
  if (skipWorktree.length > 0) {
    git(location, ['update-index', '--no-skip-worktree', '-z', '--stdin'], timeoutMs, Buffer.from(`${skipWorktree.join('\0')}\0`));
  }
}

/**
 * Removes a branch's worktree and its directory. Only that location is touched: a repository-wide prune could drop
 * the Git administration of an unrelated linked worktree that is only temporarily unavailable. A worktree git no
 * longer registers is a no-op; any other failure (a lock) stops the command before the directory is deleted.
 */
function removeBranchWorktree(root: string, location: string, timeoutMs?: number): void {
  try {
    git(root, ['worktree', 'remove', '--force', location], timeoutMs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('is not a working tree')) throw error;
  }
  rmSync(location, { recursive: true, force: true });
}

/** Options for {@link createLocalWorktreeProvider}. */
export interface LocalWorktreeOptions {
  /** Bound on one git call. Tests shorten it to exercise the timeout path. */
  readonly gitTimeoutMs?: number;
}

export function createLocalWorktreeProvider(cwd: string, options: LocalWorktreeOptions = {}): SandboxProvider {
  const gitTimeoutMs = options.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const root = repoToplevel(cwd, gitTimeoutMs);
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
      // A release in another process deletes the shadow ref once the last holder goes. Creating the checkpoint and
      // registering the parent holder under one registry lock keeps that release from landing between them, which
      // would leave a listed snapshot whose ref is already gone.
      return update((registry) => {
        const dirty = dirtySubmodules(root, ownPaths, gitTimeoutMs);
        if (dirty.length > 0) {
          throw new SandboxError(
            'dirty_submodule',
            `submodule worktree has changes a snapshot cannot capture: ${dirty.join(', ')}; commit or stash them, then snapshot again`,
          );
        }
        const unpublished = unpublishedSubmodules(root, ownPaths, gitTimeoutMs);
        if (unpublished.length > 0) {
          throw new SandboxError(
            'unpublished_submodule',
            `submodule worktree is at a commit its origin remote refs do not contain: ${unpublished.join(', ')}; push or fetch it, then snapshot again`,
          );
        }
        // The label carries the worktree key: linked worktrees share refs/omc/checkpoints, and two of them can build
        // the same tree in the same second. The key keeps their shadow commits apart, while a repeated snapshot of an
        // unchanged tree in one worktree keeps its commit.
        const shortId = createCheckpoint(root, `sandbox:${handle.sandbox_id}:${worktreeKey(root)}`, {
          exclude: ownPaths,
          refPrefix: CHECKPOINT_REF_PREFIX,
          gitTimeoutMs,
        });
        const nativeRef = git(root, ['rev-parse', '--verify', `${shortId}^{commit}`], gitTimeoutMs);
        const tree = git(root, ['rev-parse', `${nativeRef}^{tree}`], gitTimeoutMs);
        const descriptor: SandboxSnapshotDescriptor = {
          snapshot_id: shortId,
          parent_sandbox_id: handle.sandbox_id,
          fidelity_tier: 'filesystem_only',
          rootfs_digest: tree,
          byte_size: treeByteSize(root, tree, gitTimeoutMs),
        };
        // An unchanged tree gives the same shadow commit, so the record may already exist with its branch holders.
        const existing = registry.snapshots[nativeRef];
        const embedded = unmappedGitlinks(root, nativeRef, ownPaths, gitTimeoutMs);
        if (embedded.length > 0) {
          if (!existing) {
            try {
              removeShadowRef(root, nativeRef, gitTimeoutMs);
            } catch {
              // The preflight error is the one to report.
            }
          }
          throw new SandboxError(
            'embedded_repository',
            `Git repositories have no submodule mapping a fork could use: ${embedded.join(', ')}; add them as submodules or move them out of the worktree, then snapshot again`,
          );
        }
        const captured = capturedSubmoduleProblems(root, nativeRef, ownPaths, gitTimeoutMs);
        if (captured.length > 0) {
          if (!existing) {
            try {
              removeShadowRef(root, nativeRef, gitTimeoutMs);
            } catch {
              // The preflight error is the one to report.
            }
          }
          const dirty = captured.filter((problem) => problem.reason === 'dirty').map((problem) => problem.path);
          if (dirty.length > 0) {
            throw new SandboxError(
              'dirty_submodule',
              `submodule worktree has changes a snapshot cannot capture: ${dirty.join(', ')}; commit or stash them, then snapshot again`,
            );
          }
          const unpublished = captured.filter((problem) => problem.reason === 'unpublished').map((problem) => problem.path);
          throw new SandboxError(
            'unpublished_submodule',
            `submodule worktree is at a commit its origin remote refs do not contain: ${unpublished.join(', ')}; push or fetch it, then snapshot again`,
          );
        }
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
        try {
          save(registry);
        } catch (error) {
          // A first snapshot whose record never reached the registry would leave its ref and captured data behind.
          if (!existing) {
            try {
              removeShadowRef(root, nativeRef, gitTimeoutMs);
            } catch {
              // The save error is the one to report.
            }
          }
          throw error;
        }
        return descriptor;
      });
    },

    fork(snapshotId: string): SandboxBranchHandle {
      return update((registry) => {
        const found = findSnapshot(registry, snapshotId);
        if (!found) throw new SandboxError('snapshot_not_found', `unknown snapshot "${snapshotId}"`);

        const branchIsolationId = randomBytes(6).toString('hex');
        const location = join(sandboxesRoot, branchIsolationId);
        try {
          git(root, ['worktree', 'add', '--detach', location, found.ref], gitTimeoutMs);
          if (isSparseCheckout(root, gitTimeoutMs)) materializeWorktree(root, location, found.ref, gitTimeoutMs);
        } catch (error) {
          // A checkout hook can fail or block after git has created and registered the worktree; nothing else would
          // remove it. Cleanup keeps the normal bound, not a shortened one, so a timeout can still be cleaned up.
          try {
            removeBranchWorktree(root, location);
          } catch {
            // The add error is the one to report.
          }
          throw error;
        }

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
        // The location comes from the registry file: never remove a path outside the sandboxes directory, even
        // through a symlink placed in it.
        if (!isInsideResolved(sandboxesRoot, branch.location)) {
          throw new SandboxError('unsafe_branch_location', `branch ${branchIsolationId} is recorded at ${branch.location}, outside ${sandboxesRoot}; not removing it`);
        }
        const descendants = descendantWorktrees(root, branch.location, gitTimeoutMs);
        if (descendants.length > 0) {
          throw new SandboxError(
            'branch_has_descendants',
            `branch ${branchIsolationId} contains live worktrees: ${descendants.join(', ')}; destroy them first`,
          );
        }
        const nested = nestedSnapshotRegistries(branch.location);
        if (nested.length > 0) {
          throw new SandboxError(
            'branch_has_snapshots',
            `branch ${branchIsolationId} contains snapshots still held in ${nested.join(', ')}; release them first`,
          );
        }
        removeBranchWorktree(root, branch.location, gitTimeoutMs);
        delete registry.branches[branchIsolationId];
        const gone = dropHolder(registry, branch.snapshot_ref, branchHolder(branchIsolationId));
        // Deleting the ref before saving keeps a failed deletion retryable: the record is still on disk.
        if (gone) removeShadowRef(root, gone.native_ref, gitTimeoutMs);
        try {
          save(registry);
        } catch (error) {
          // The old record is still on disk; put its ref back so a retry can still use the snapshot.
          if (gone) {
            try {
              restoreShadowRef(root, gone.native_ref, gitTimeoutMs);
            } catch {
              // The save error is the one to report.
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
        if (!found?.record.holders.includes(PARENT_HOLDER)) return false;
        const gone = dropHolder(registry, found.ref, PARENT_HOLDER);
        // Deleting the ref before saving keeps a failed deletion retryable: the record is still on disk.
        if (gone) removeShadowRef(root, gone.native_ref, gitTimeoutMs);
        try {
          save(registry);
        } catch (error) {
          // The old record is still on disk; put its ref back so a retry can still use the snapshot.
          if (gone) {
            try {
              restoreShadowRef(root, gone.native_ref, gitTimeoutMs);
            } catch {
              // The save error is the one to report.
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
