/**
 * local_worktree provider: a snapshot is an OMC checkpoint (a git shadow commit that holds tracked and untracked
 * files), a branch is a detached git worktree under `.omc/sandboxes/`. Filesystem only: no process state is captured.
 */

import { spawnSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { existsSync, realpathSync, rmSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { createCheckpoint } from '../checkpoint/index.js';
import { withFileLockSync } from '../../lib/file-lock.js';
import { resolveOmcPath } from '../../lib/worktree-paths.js';
import {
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
const DEFAULT_GIT_TIMEOUT_MS = 10_000;
const CHECKPOINT_REF_PREFIX = 'refs/omc/checkpoints/';
const REGISTRY_LOCK_TIMEOUT_MS = 10_000;

/**
 * Runs one git command as a process-group leader and bounds the whole tree. A synchronous
 * `execFileSync` timeout can only kill the direct git child; a hook or other descendant that
 * ignores SIGTERM would keep the pane lock and event loop blocked. This helper runs in a
 * child Node process whose own event loop can enforce the SIGTERM/SIGKILL process-group deadline.
 */
const GIT_SUBPROCESS_SOURCE = [
  "const { spawn, spawnSync } = require('node:child_process');",
  "const { writeSync } = require('node:fs');",
  "const [cwd, timeoutArg, ...args] = process.argv.slice(1);",
  "const timeoutMs = Number(timeoutArg);",
  "const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true, env: process.env });",
  "child.stdout.on('data', chunk => process.stdout.write(chunk));",
  "child.stderr.on('data', chunk => process.stderr.write(chunk));",
  "let settled = false;",
  "let timedOut = false;",
  "let forced = false;",
  "let sweep = null;",
  "let timer = null;",
  "const clear = () => { if (timer) clearTimeout(timer); if (sweep) clearInterval(sweep); timer = null; sweep = null; };",
  "const signalGroup = (signal) => {",
  "  if (process.platform === 'win32') {",
  "    try { spawnSync('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: 2000 }); } catch {}",
  "    return;",
  "  }",
  "  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }",
  "};",
  "const groupAlive = () => {",
  "  if (process.platform === 'win32') return false;",
  "  try { process.kill(-child.pid, 0); return true; } catch (error) { return Boolean(error && error.code === 'EPERM'); }",
  "};",
  "const failTimeout = (detail) => {",
  "  if (settled) return;",
  "  settled = true;",
  "  clear();",
  "  try { child.kill('SIGKILL'); } catch {}",
  "  writeSync(2, 'git command timed out after ' + timeoutMs + 'ms' + (detail ? ': ' + detail : '') + '\\n');",
  "  process.exit(124);",
  "};",
  "timer = setTimeout(() => {",
  "  if (settled) return;",
  "  timedOut = true;",
  "  if (process.platform === 'win32') {",
  "    signalGroup('SIGKILL');",
  "    setTimeout(() => failTimeout('process tree kill requested'), 250);",
  "    return;",
  "  }",
  "  signalGroup('SIGTERM');",
  "  const started = Date.now();",
  "  sweep = setInterval(() => {",
  "    const elapsed = Date.now() - started;",
  "    if (elapsed >= 500 && !forced) { forced = true; signalGroup('SIGKILL'); }",
  "    if (!groupAlive()) { failTimeout('process tree terminated'); return; }",
  "    if (elapsed >= 3000) failTimeout('process tree still live after SIGKILL');",
  "  }, 25);",
  "}, timeoutMs);",
  "child.on('error', error => {",
  "  if (settled) return;",
  "  settled = true;",
  "  clear();",
  "  writeSync(2, String(error && error.message || error) + '\\n');",
  "  process.exitCode = 127;",
  "});",
  "child.on('close', (code, signal) => {",
  "  if (settled || timedOut) return;",
  "  settled = true;",
  "  clear();",
  "  process.exitCode = code === null ? 1 : code;",
  "});",
].join('\n');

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

function gitTimeoutMs(): number {
  const configured = Number(process.env.OMC_SANDBOX_GIT_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_GIT_TIMEOUT_MS;
}

function git(cwd: string, args: readonly string[]): string {
  const timeoutMs = gitTimeoutMs();
  const result = spawnSync(
    process.execPath,
    ['-e', GIT_SUBPROCESS_SOURCE, cwd, String(timeoutMs), ...args],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      windowsHide: true,
      timeout: timeoutMs + 5_000,
    },
  );
  if (result.error || result.status !== 0) {
    const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
    const detail = stderr || result.error?.message || `git ${args[0]} exited with ${result.status ?? 'signal'}`;
    throw new SandboxError('git_failed', `git ${args[0]} failed: ${detail}`);
  }
  return (result.stdout ?? '').trim();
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

function canonicalExisting(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** Resolve symlinks in the existing part of a path, preserving any missing suffix for containment checks. */
function resolvedPath(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return suffix.length === 0 ? real : join(real, ...suffix.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      suffix.push(basename(current));
      current = parent;
    }
  }
}

/** Git common directory shared by all linked worktrees of one repository. */
function gitCommonDir(root: string): string {
  const raw = git(root, ['rev-parse', '--git-common-dir']);
  return canonicalExisting(isAbsolute(raw) ? raw : resolve(root, raw));
}

/** The main worktree anchors shared sandbox state so every linked worktree sees the same files. */
function mainWorktreeRoot(root: string): string {
  const listed = git(root, ['worktree', 'list', '--porcelain']);
  for (const line of listed.split('\n')) {
    if (line.startsWith('worktree ')) return canonicalExisting(line.slice('worktree '.length));
  }
  return canonicalExisting(root);
}

function registryPathFor(commonGitDir: string, anchor: string): string {
  const id = createHash('sha256').update(commonGitDir).digest('hex').slice(0, 24);
  return resolveOmcPath(`state/sandbox/registry-${id}.json`, anchor);
}

/** Linked worktrees share one registry and checkpoint ref namespace so holder accounting follows the refs. */
export function localWorktreeRegistryPath(repoRoot: string): string {
  let root: string;
  try {
    root = repoToplevel(repoRoot);
  } catch {
    const canonical = canonicalExisting(repoRoot);
    const id = createHash('sha256').update(canonical).digest('hex').slice(0, 24);
    return resolveOmcPath(`state/sandbox/registry-${id}.json`, repoRoot);
  }
  return registryPathFor(gitCommonDir(root), mainWorktreeRoot(root));
}

function rollbackWorktree(root: string, location: string): void {
  try {
    git(root, ['worktree', 'remove', '--force', location]);
  } catch {
    // A failed worktree add can leave registration or files behind after a hook abort; remove both best-effort.
    try { rmSync(location, { recursive: true, force: true }); } catch { /* best effort */ }
    try { git(root, ['worktree', 'prune']); } catch { /* cleanup must not mask the original failure */ }
  }
  if (existsSync(location)) {
    try { rmSync(location, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

export function createLocalWorktreeProvider(cwd: string): SandboxProvider {
  const root = repoToplevel(cwd);
  const commonGitDir = gitCommonDir(root);
  const anchor = mainWorktreeRoot(root);
  const registryPath = registryPathFor(commonGitDir, anchor);
  const sandboxesRoot = resolveOmcPath('sandboxes', anchor);
  // The lock lives in the common git directory so taking it does not add a file to any worktree being snapshotted.
  const registryLockPath = join(commonGitDir, 'omc-sandbox-registry.lock');
  const worktreeId = createHash('sha256').update(canonicalExisting(root)).digest('hex').slice(0, 24);
  const parentHolder = `parent:${worktreeId}`;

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
          if (!existing.holders.includes(parentHolder)) existing.holders.push(parentHolder);
        } else {
          registry.snapshots[nativeRef] = {
            provider_id: 'local_worktree',
            native_ref: nativeRef,
            descriptor,
            holders: [parentHolder],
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
        try {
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
        } catch (error) {
          rollbackWorktree(root, location);
          throw error;
        }
      });
    },

    destroy(branchIsolationId: string): void {
      locked(() => {
        const registry = load();
        const branch = registry.branches[branchIsolationId];
        if (!branch) return;
        // The location comes from the registry file: never remove a path outside the sandboxes directory, even through a symlink.
        if (!isInside(sandboxesRoot, branch.location)
          || !isInside(resolvedPath(sandboxesRoot), resolvedPath(branch.location))) {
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
        const gone = dropHolder(registry, found.ref, parentHolder);
        save(registry);
        if (gone) removeShadowRef(root, gone.native_ref);
      });
    },

    list(): SandboxListing {
      return listProvider(load(), 'local_worktree');
    },
  };
}
