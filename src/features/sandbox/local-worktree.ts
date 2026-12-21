/**
 * local_worktree provider: a snapshot is an OMC checkpoint (a git shadow commit that holds tracked and untracked
 * files), a branch is a detached git worktree under `.omc/sandboxes/`. Filesystem only: no process state is captured.
 */

import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, type Dirent } from 'fs';
import { homedir, userInfo } from 'os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'path';
import { createCheckpoint } from '../checkpoint/index.js';
import { acquireFileLockSync, releaseFileLockSync, withFileLockSync, type FileLockHandle } from '../../lib/file-lock.js';
import { resolveOmcPath, getUserOmcPath } from '../../lib/worktree-paths.js';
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
function registryKeyFor(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 16);
}

export function registryPathFor(root: string): string {
  return resolveOmcPath(`state/sandbox/registry-${registryKeyFor(root)}.json`, root);
}

/** Registry locks live outside every checkout and independent of per-process temporary-directory settings. */
export function sandboxLockPathFor(registryPath: string): string {
  const key = createHash('sha256').update(canonicalPath(registryPath)).digest('hex');
  const scope =
    typeof process.getuid === 'function'
      ? `uid-${process.getuid()}`
      : createHash('sha256').update(process.env.USER ?? process.env.USERNAME ?? 'user').digest('hex').slice(0, 16);
  const candidates: string[] = [];
  try {
    const accountHome = userInfo().homedir;
    if (accountHome) candidates.push(getUserOmcPath(accountHome, 'sandbox-locks', scope));
  } catch {
    // Fall through to the environment home.
  }
  try {
    const home = homedir();
    if (home) candidates.push(getUserOmcPath(home, 'sandbox-locks', scope));
  } catch {
    // Fall through to the shared temporary root.
  }
  const usable = (dir: string): boolean => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      accessSync(dir, fsConstants.W_OK);
      return true;
    } catch {
      return false;
    }
  };
  const homeRoot = candidates.find(usable);
  if (homeRoot) return join(homeRoot, `${key}.lock`);
  const tmpBase = process.platform === 'win32' ? process.env.TEMP ?? process.env.TMP ?? homedir() : '/tmp';
  return join(tmpBase, `omc-sandbox-locks-${scope}`, `${key}.lock`);
}

/** Whether `path` is strictly below `parent`. */
function isInside(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
}

/** Resolves symlinks in the existing prefix of `path`, keeping the non-existing tail as it was given. */
function canonicalPath(path: string): string {
  let current = path;
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  const base = existsSync(current) ? realpathSync(current) : current;
  return tail.length > 0 ? join(base, ...tail) : base;
}

function git(cwd: string, args: readonly string[]): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER_BYTES, windowsHide: true }).trim();
  } catch (error) {
    const detail = String((error as { stderr?: unknown }).stderr ?? '').trim() || (error as Error).message;
    throw new SandboxError('git_failed', `git ${args[0]} failed: ${detail}`);
  }
}

/** Runs git against a git directory directly, for cleanup after the checkout itself was removed. */
function gitInDir(gitDir: string, args: readonly string[]): string {
  try {
    return execFileSync('git', ['--git-dir', gitDir, ...args], {
      cwd: gitDir,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      windowsHide: true,
    }).trim();
  } catch (error) {
    const detail = String((error as { stderr?: unknown }).stderr ?? '').trim() || (error as Error).message;
    throw new SandboxError('git_failed', `git ${args[0]} failed: ${detail}`);
  }
}

/** Runs git from the checkout when it exists, or from its surviving git directory for cleanup. */
function gitAt(root: string, gitDir: string | undefined, args: readonly string[]): string {
  if (existsSync(root)) return git(root, args);
  if (gitDir && existsSync(gitDir)) return gitInDir(gitDir, args);
  return git(root, args);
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
function removeShadowRef(root: string, nativeRef: string, gitDir?: string): void {
  const ref = `${CHECKPOINT_REF_PREFIX}${nativeRef}`;
  if (existsSync(root)) {
    git(root, ['update-ref', '-d', ref]);
  } else if (gitDir && existsSync(gitDir)) {
    gitInDir(gitDir, ['update-ref', '-d', ref]);
  }
  // Both the checkout and its git directory are gone, so the ref went with them.
}

function restoreShadowRef(root: string, nativeRef: string, gitDir?: string): void {
  const ref = `${CHECKPOINT_REF_PREFIX}${nativeRef}`;
  if (existsSync(root)) {
    git(root, ['update-ref', ref, nativeRef]);
  } else if (gitDir && existsSync(gitDir)) {
    gitInDir(gitDir, ['update-ref', ref, nativeRef]);
  }
}

function registeredWorktrees(root: string, gitDir?: string): string[] {
  return gitAt(root, gitDir, ['worktree', 'list', '--porcelain', '-z'])
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
}

function isRegisteredWorktree(root: string, location: string, gitDir?: string): boolean {
  const target = canonicalPath(location);
  return registeredWorktrees(root, gitDir).some((candidate) => candidate === location || canonicalPath(candidate) === target);
}

/** Removes only a branch's worktree registration and its directory, never pruning other worktrees. */
function removeBranchWorktree(root: string, location: string, gitDir?: string): void {
  // git worktree remove also unregisters a missing directory; only call it when this location is registered,
  // so failures such as a locked worktree propagate instead of being mistaken for an absent registration.
  if (isRegisteredWorktree(root, location, gitDir)) {
    gitAt(root, gitDir, ['worktree', 'remove', '--force', location]);
  }
  rmSync(location, { recursive: true, force: true });
}

/** Refuses to remove a checkout that contains another registered worktree, such as a nested sandbox. */
function assertNoNestedWorktrees(root: string, location: string, gitDir?: string): void {
  const outer = canonicalPath(location);
  for (const candidate of registeredWorktrees(root, gitDir)) {
    const inner = canonicalPath(candidate);
    if (inner !== outer && isInside(outer, inner)) {
      throw new SandboxError(
        'nested_worktrees',
        `branch at ${location} contains the registered worktree ${candidate}; destroy the nested branch first`,
      );
    }
  }
}

/** Nested sandbox registries and nested Git repository roots below a checkout. */
function nestedSandboxState(location: string): { registries: string[]; roots: string[] } {
  const registries: string[] = [];
  const roots = new Set<string>();
  if (!existsSync(location)) return { registries, roots: [location] };
  roots.add(location);
  const pending = [location];
  while (pending.length > 0) {
    const dir = pending.pop() as string;
    if (basename(dir) === 'sandbox' && basename(dirname(dir)) === 'state') {
      for (const file of readdirSync(dir)) {
        if (/^registry-[0-9a-f]{16}\.json$/.test(file)) registries.push(join(dir, file));
      }
      // Keep descending: an independent child repository can live under state/sandbox too.
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    let isGitRoot = false;
    for (const entry of entries) {
      if (entry.name === '.git') {
        isGitRoot = true;
        continue;
      }
      if (!entry.isDirectory()) continue;
      pending.push(join(dir, entry.name));
    }
    if (isGitRoot) roots.add(dir);
  }
  return { registries, roots: [...roots] };
}

/**
 * Acquires nested registry locks and refuses removal while a nested snapshot or branch exists. The returned
 * handles are held through checkout removal so a nested snapshot cannot start in the middle of deletion.
 */
function lockNestedSandboxes(location: string): FileLockHandle[] {
  const handles: FileLockHandle[] = [];
  const lockedLockPaths = new Set<string>();
  const candidateRegistries = new Set<string>();
  const knownRoots = new Set<string>();
  const ensureRegistryLocked = (registryPath: string): boolean => {
    candidateRegistries.add(registryPath);
    if (!existsSync(location)) return false;
    const lockPath = sandboxLockPathFor(registryPath);
    if (lockedLockPaths.has(lockPath)) return false;
    lockedLockPaths.add(lockPath);
    const handle = acquireFileLockSync(lockPath, { timeoutMs: 0 });
    if (!handle) {
      throw new SandboxError('nested_sandboxes', `branch at ${location} has an in-flight nested sandbox update at ${lockPath}`);
    }
    handles.push(handle);
    return true;
  };
  const addRoot = (rootPath: string): boolean => {
    let changed = false;
    for (const root of [rootPath, canonicalPath(rootPath)]) {
      if (knownRoots.has(root)) continue;
      knownRoots.add(root);
      if (ensureRegistryLocked(registryPathFor(root))) changed = true;
    }
    return changed;
  };
  const inspect = (registryPath: string): void => {
    if (!existsSync(registryPath)) return;
    const nested = readRegistry(registryPath);
    if (Object.keys(nested.snapshots).length > 0 || Object.keys(nested.branches).length > 0) {
      throw new SandboxError(
        'nested_sandboxes',
        `branch at ${location} contains sandbox state at ${registryPath}; release or destroy the nested sandboxes first`,
      );
    }
  };
  try {
    for (let pass = 0; pass < 8; pass += 1) {
      const state = nestedSandboxState(location);
      let changed = false;
      for (const rootPath of state.roots) {
        if (existsSync(location) || candidateRegistries.size > 0) {
          if (addRoot(rootPath)) changed = true;
        }
      }
      for (const registryPath of state.registries) {
        if (ensureRegistryLocked(registryPath)) changed = true;
      }
      if (!existsSync(location)) {
        // Still inspect candidate registries even if the checkout already disappeared.
        for (const rootPath of state.roots) {
          candidateRegistries.add(registryPathFor(rootPath));
          candidateRegistries.add(registryPathFor(canonicalPath(rootPath)));
        }
      }
      const toInspect = new Set([...candidateRegistries, ...state.registries]);
      for (const registryPath of toInspect) inspect(registryPath);
      if (!changed) return handles;
    }
    throw new SandboxError('nested_sandboxes', `branch at ${location} nested repository set kept changing during cleanup`);
  } catch (error) {
    for (const handle of handles) releaseFileLockSync(handle);
    throw error;
  }
}

function snapshotHasSubmodules(root: string, commitish: string): boolean {
  return git(root, ['ls-tree', '-r', '-z', commitish])
    .split('\0')
    .some((entry) => entry.startsWith('160000 '));
}

function snapshotHasSymlinks(root: string, commitish: string): boolean {
  return git(root, ['ls-tree', '-r', '-z', commitish])
    .split('\0')
    .some((entry) => entry.startsWith('120000 '));
}

function checkoutCreatesSymlinks(root: string): boolean {
  try {
    return git(root, ['config', '--bool', '--get', 'core.symlinks']) !== 'false';
  } catch {
    return true;
  }
}

export function createLocalWorktreeProvider(cwd: string): SandboxProvider {
  const root = repoToplevel(cwd);
  const registryPath = registryPathFor(root);
  // Namespace snapshot refs by the resolved registry path: different worktrees or OMC_STATE_DIR roots may share a
  // Git root and still need distinct checkpoint refs for the same tree and commit second.
  const refNamespace = createHash('sha256').update(registryPath).digest('hex').slice(0, 16);
  const sandboxesRoot = resolveOmcPath('sandboxes', root);
  const gitCommonDir = canonicalPath(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  // The sandbox's own files must not enter a snapshot, or a fork would restore them into the branch. Resolve both
  // the root and the state paths first, so a symlinked OMC_STATE_DIR inside the checkout is still excluded.
  const canonicalRoot = canonicalPath(root);
  const ownPaths = [sandboxesRoot, dirname(registryPath)]
    .map((path) => canonicalPath(path))
    .filter((path) => isInside(canonicalRoot, path))
    .map((path) => relative(canonicalRoot, path).split(sep).join('/'));

  const load = (): SandboxRegistry => readRegistry(registryPath);
  const save = (registry: SandboxRegistry): void => writeRegistry(registryPath, registry);
  /** Runs one read-modify-write of the registry under its lock, so concurrent sandbox commands do not lose updates. */
  const update = <T>(mutate: (registry: SandboxRegistry) => T): T =>
    withFileLockSync(sandboxLockPathFor(registryPath), () => mutate(load()), { timeoutMs: REGISTRY_LOCK_TIMEOUT_MS });

  return {
    id: 'local_worktree',
    peakTier: 'filesystem_only',

    snapshot(handle: SandboxHandle, request: SnapshotRequest): SandboxSnapshotDescriptor {
      assertSnapshotRequest(handle, request.target_tier, 'filesystem_only');
      return update((registry) => {
        // Include the registry namespace in the label: linked worktrees and separate state dirs share
        // refs/omc/checkpoints/, and the label keeps their otherwise identical commits (same tree, parent, and second)
        // on separate refs.
        const shortId = createCheckpoint(root, `sandbox:${handle.sandbox_id}:${refNamespace}`, { exclude: ownPaths });
        const nativeRef = git(root, ['rev-parse', '--verify', `${shortId}^{commit}`]);
        const existing = registry.snapshots[nativeRef];
        try {
          const tree = git(root, ['rev-parse', `${nativeRef}^{tree}`]);
          const descriptor: SandboxSnapshotDescriptor = {
            snapshot_id: shortId,
            parent_sandbox_id: handle.sandbox_id,
            fidelity_tier: 'filesystem_only',
            rootfs_digest: tree,
            byte_size: treeByteSize(root, tree),
          };
          // An unchanged tree gives the same shadow commit, so the record may already exist with its branch holders.
          if (existing) {
            if (!existing.holders.includes(PARENT_HOLDER)) existing.holders.push(PARENT_HOLDER);
            if (!existing.git_common_dir) existing.git_common_dir = gitCommonDir;
          } else {
            registry.snapshots[nativeRef] = {
              provider_id: 'local_worktree',
              native_ref: nativeRef,
              descriptor,
              git_common_dir: gitCommonDir,
              holders: [PARENT_HOLDER],
            };
          }
          save(registry);
          return descriptor;
        } catch (error) {
          // The record never reached the registry, so no holder could ever release the ref it created.
          if (!existing) {
            try {
              removeShadowRef(root, nativeRef, gitCommonDir);
            } catch {
              // The save error is the one to report.
            }
          }
          throw error;
        }
      });
    },

    fork(snapshotId: string): SandboxBranchHandle {
      return update((registry) => {
        const found = findSnapshot(registry, snapshotId);
        if (!found) throw new SandboxError('snapshot_not_found', `unknown snapshot "${snapshotId}"`);
        if (snapshotHasSubmodules(root, found.ref)) {
          throw new SandboxError('submodules_unsupported', 'local_worktree cannot materialize submodules in a fork');
        }
        if (snapshotHasSymlinks(root, found.ref) && !checkoutCreatesSymlinks(root)) {
          throw new SandboxError('symlinks_unsupported', 'local_worktree cannot materialize symlinks when core.symlinks is false');
        }

        const branchIsolationId = randomBytes(6).toString('hex');
        const location = join(sandboxesRoot, branchIsolationId);
        const locationExisted = existsSync(location);
        const registeredBeforeAdd = isRegisteredWorktree(root, location);

        const achieved = 'filesystem_only' as const;
        const snapshot_id = found.record.descriptor.snapshot_id;
        try {
          git(root, ['worktree', 'add', '--detach', location, found.ref]);
          // A linked worktree inherits sparse-checkout settings; disable them only in this checkout so every
          // captured file is present in the branch.
          git(location, ['sparse-checkout', 'disable']);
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
          // The branch never reached the registry, so nothing else would ever remove its worktree, including one
          // that git registered before a checkout hook failed. Never remove a pre-existing registration at this path.
          const registeredByThisAttempt = !registeredBeforeAdd && isRegisteredWorktree(root, location);
          if (!locationExisted || registeredByThisAttempt) {
            try {
              removeBranchWorktree(root, location);
            } catch {
              // The original error is the one to report.
            }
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
        // The location comes from the registry file: never remove a path outside the sandboxes directory, and
        // check the canonical path too so a symlink inside it cannot reach an outside worktree.
        if (
          !isAbsolute(branch.location) ||
          !isInside(sandboxesRoot, branch.location) ||
          !isInside(canonicalPath(sandboxesRoot), canonicalPath(branch.location))
        ) {
          throw new SandboxError('unsafe_branch_location', `branch ${branchIsolationId} is recorded at ${branch.location}, outside ${sandboxesRoot}; not removing it`);
        }
        assertNoNestedWorktrees(root, branch.location, gitCommonDir);
        const nestedLocks = lockNestedSandboxes(branch.location);
        try {
          removeBranchWorktree(root, branch.location, gitCommonDir);
          delete registry.branches[branchIsolationId];
          const gone = dropHolder(registry, branch.snapshot_ref, branchHolder(branchIsolationId));
          if (gone) removeShadowRef(root, gone.native_ref, gone.git_common_dir ?? gitCommonDir);
          try {
            save(registry);
          } catch (error) {
            if (gone) {
              try {
                restoreShadowRef(root, gone.native_ref, gone.git_common_dir ?? gitCommonDir);
              } catch {
                // The save error is the one to report.
              }
            }
            throw error;
          }
          return true;
        } finally {
          for (const handle of nestedLocks) releaseFileLockSync(handle);
        }
      });
    },

    release(snapshotId: string): boolean {
      return update((registry) => {
        const found = findSnapshot(registry, snapshotId);
        if (!found?.record.holders.includes(PARENT_HOLDER)) return false;
        const gone = dropHolder(registry, found.ref, PARENT_HOLDER);
        if (gone) removeShadowRef(root, gone.native_ref, gone.git_common_dir ?? gitCommonDir);
        try {
          save(registry);
        } catch (error) {
          if (gone) {
            try {
              restoreShadowRef(root, gone.native_ref, gone.git_common_dir ?? gitCommonDir);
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
