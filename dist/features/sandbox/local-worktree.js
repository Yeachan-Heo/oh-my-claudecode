/**
 * local_worktree provider: a snapshot is an OMC checkpoint (a git shadow commit that holds tracked and untracked
 * files), a branch is a detached git worktree under `.omc/sandboxes/`. Filesystem only: no process state is captured.
 */
import { spawnSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { createCheckpoint, UnbornNestedRepositoryError } from '../checkpoint/index.js';
import { readRegularFile } from '../../../scripts/lib/regular-file.mjs';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { OmcPaths, findWorkspaceRoot, resolveOmcPath } from '../../lib/worktree-paths.js';
import { PARENT_HOLDER, branchHolder, dropHolder, findSnapshot, listProvider, readRegistry, writeRegistry, } from './registry.js';
import { SandboxError, assertSnapshotRequest, } from './spi.js';
/** Claude Code's checkouts, relative to the repository root. They are other worktrees, never sandbox content. */
export const CLAUDE_WORKTREES = '.claude/worktrees';
const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;
/** Bound on one git call: a checkout hook that blocks must fail the sandbox command, not stall the server. */
const GIT_TIMEOUT_MS = 60_000;
/** `OMC_SANDBOX_GIT_TIMEOUT_MS` shortens or extends the bound; a host whose checkouts legitimately run long can raise it. */
function envGitTimeoutMs(fallback = GIT_TIMEOUT_MS) {
    const override = Number(process.env.OMC_SANDBOX_GIT_TIMEOUT_MS);
    return Number.isFinite(override) && override > 0 ? override : fallback;
}
/** How long a registry update waits for another sandbox command to finish its own. */
const REGISTRY_LOCK_TIMEOUT_MS = 30_000;
/** The timeout of the synchronous provider call now running. Calls are synchronous, so one slot is enough. */
let activeGitTimeoutMs = GIT_TIMEOUT_MS;
function withGitTimeout(timeoutMs, fn) {
    const previous = activeGitTimeoutMs;
    activeGitTimeoutMs = timeoutMs;
    try {
        return fn();
    }
    finally {
        activeGitTimeoutMs = previous;
    }
}
/** The repository's own worktree: the only parent a local_worktree snapshot is taken from. */
export const LOCAL_WORKTREE_HANDLE = {
    sandbox_id: 'worktree',
    provider_id: 'local_worktree',
};
/**
 * The key of a sandbox registry: a digest of the worktree's toplevel. Sub-repositories that share a workspace `.omc/`
 * each get their own, so one never lists, resolves or removes another's snapshots and branches.
 */
export function registryKeyFor(root) {
    return createHash('sha256').update(root).digest('hex').slice(0, 16);
}
/** The registry of one repository. */
export function registryPathFor(root) {
    return resolveOmcPath(`state/sandbox/registry-${registryKeyFor(root)}.json`, root);
}
/**
 * The refs that keep one worktree's snapshots reachable. Every worktree names its own namespace: linked worktrees of
 * one repository share an object database, so an unchanged tree snapshotted at the same timestamp is the same shadow
 * commit in both, and a ref under a shared name would let one worktree's release delete the commit the other holds.
 */
function retentionRefPrefix(registryKey) {
    return `refs/omc/sandboxes/${registryKey}/`;
}
/** The refs that keep this registry's module snapshot commits reachable in a module's own object store. */
function moduleRefPrefix(registryKey) {
    return `refs/omc/sandbox/${registryKey}/`;
}
/** Whether `path` is strictly below `parent`. */
function isInside(parent, path) {
    const rel = relative(parent, path);
    return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
}
/**
 * Resolves a path to its physical form even when it does not exist: the deepest existing ancestor is resolved with
 * realpath and the missing components are appended, so a path through a symlinked state directory compares in the
 * same namespace as the sandbox root.
 */
function resolveThroughExisting(path) {
    const missing = [];
    let current = path;
    while (!existsSync(current)) {
        missing.unshift(basename(current));
        const parent = dirname(current);
        if (parent === current)
            return path;
        current = parent;
    }
    return join(realpathSync(current), ...missing);
}
/** Whether `path` is strictly below `parent` once symlinks are resolved. */
function isInsideResolved(parent, path) {
    let resolvedParent = parent;
    try {
        resolvedParent = realpathSync(parent);
    }
    catch {
        // No parent directory: nothing below it can exist, so the lexical form decides.
    }
    return isInside(resolvedParent, resolveThroughExisting(path));
}
export function git(cwd, args, options = {}) {
    const timeoutMs = envGitTimeoutMs(activeGitTimeoutMs);
    // The error names the subcommand the caller asked for, not the `--git-dir` argument that precedes it.
    const argv = options.gitDir !== undefined ? ['--git-dir', options.gitDir, ...args] : args;
    const spawnOptions = {
        cwd,
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        timeout: timeoutMs,
        ...(options.env ? { env: options.env } : {}),
        ...(options.input !== undefined ? { input: options.input } : {}),
        // A new process group lets a timed-out git take its checkout hooks with it instead of leaving them running.
        detached: process.platform !== 'win32',
        windowsHide: true,
    };
    const result = spawnSync('git', argv, spawnOptions);
    const failure = result.error;
    const timedOut = failure?.code === 'ETIMEDOUT' || result.signal != null;
    if (timedOut && process.platform !== 'win32' && result.pid) {
        try {
            process.kill(-result.pid, 'SIGKILL');
        }
        catch {
            // The group is already gone.
        }
    }
    if (failure || result.status !== 0) {
        const detail = String(result.stderr ?? '').trim() || String(failure?.message ?? '');
        const reason = timedOut ? `timed out after ${timeoutMs} ms` : detail;
        throw new SandboxError('git_failed', `git ${args[0]} failed: ${reason}`);
    }
    // A raw result keeps its bytes: trim() would cut the last line of a patch or the last NUL-separated record.
    return options.raw ? (result.stdout ?? '') : (result.stdout ?? '').trim();
}
/**
 * Runs git against a repository's common git directory. Cleanup can run after the checkout it started from is removed, so
 * the command runs from that directory, which outlives the checkout, and names the git directory explicitly.
 */
function gitInDir(gitDir, args) {
    return git(gitDir, args, { gitDir });
}
/** The common git directory of the repository `root` belongs to: shared by every checkout and kept after each is removed. */
export function commonGitDir(root) {
    return canonicalPath(resolve(root, git(root, ['rev-parse', '--git-common-dir'])));
}
export function repoToplevel(cwd) {
    const toplevel = git(cwd, ['rev-parse', '--show-toplevel']);
    if (!toplevel)
        throw new SandboxError('git_failed', 'not inside a git repository');
    return toplevel;
}
/** Total size of the files in a tree, read from the tree listing without checking anything out. */
function treeByteSize(root, tree) {
    const listing = git(root, ['ls-tree', '-r', '-l', '-z', tree]);
    let total = 0;
    for (const entry of listing.split('\0')) {
        const match = /^\d+ blob [0-9a-f]+\s+(\d+)\t/.exec(entry);
        if (match)
            total += Number(match[1]);
    }
    return total;
}
/** The path itself, or its topmost symlinked entry: git refuses a pathspec below a symlink. */
function exclusionPath(root, path) {
    const segments = path.split('/');
    for (let index = 1; index <= segments.length; index += 1) {
        const candidate = segments.slice(0, index).join('/');
        if (lstatSync(join(root, candidate), { throwIfNoEntry: false })?.isSymbolicLink())
            return candidate;
    }
    return path;
}
/** The resolved form of a path, or its lexical form when it does not exist (yet). */
export function canonicalPath(path) {
    try {
        return realpathSync(path);
    }
    catch {
        return resolve(path);
    }
}
/** The module store's git directory inside this repository's own stores, or undefined for any other location. */
function resolveModuleStore(repoGitDir, store) {
    if (store.length === 0 || isAbsolute(store) || /^[a-zA-Z]:/.test(store))
        return undefined;
    const segments = store.split(/[\\/]/);
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'))
        return undefined;
    const modulesRoot = resolve(repoGitDir, 'modules');
    const candidate = resolve(repoGitDir, store);
    if (!isInside(modulesRoot, candidate))
        return undefined;
    const canonicalModules = canonicalPath(modulesRoot);
    const canonicalCandidate = canonicalPath(candidate);
    if (!isInside(canonicalModules, canonicalCandidate))
        return undefined;
    return canonicalCandidate;
}
/** Whether git still has a worktree registered at `location`. */
function isRegisteredWorktree(gitDir, location) {
    // Git registers the resolved path, so a symlinked sandboxes directory would never match the recorded one lexically.
    const wanted = canonicalPath(location);
    return gitInDir(gitDir, ['worktree', 'list', '--porcelain'])
        .split('\n')
        .filter((line) => line.startsWith('worktree '))
        .some((line) => canonicalPath(line.slice('worktree '.length)) === wanted);
}
/**
 * Removes a branch's worktree and its directory. A worktree whose directory is already gone is still removed by path,
 * so only that one registration goes: `git worktree prune` would also drop an unrelated checkout whose directory is
 * temporarily unavailable.
 */
function removeBranchWorktree(gitDir, location) {
    const registered = isRegisteredWorktree(gitDir, location);
    // Git refuses to remove a checkout whose `.git` is gone, even with --force: the directory goes first, then its registration.
    if (!existsSync(join(location, '.git')))
        rmSync(location, { recursive: true, force: true });
    if (registered)
        gitInDir(gitDir, ['worktree', 'remove', '--force', location]);
    rmSync(location, { recursive: true, force: true });
}
/** Nested git repositories in a snapshot tree that are no declared submodule. Git stores such a directory as a gitlink
 * only, and a fork cannot materialize it without a submodule declaration, so the branch would hold an empty directory.
 */
function embeddedRepositories(root, tree) {
    // The declarations come from the tree, not the working tree: a sparse checkout can leave `.gitmodules` out while the
    // snapshot still captures it.
    const declared = new Set(declaredSubmodules(root, tree).map(([, path]) => path));
    return capturedGitlinks(root, tree)
        .map(([path]) => path)
        .filter((path) => !declared.has(path));
}
/**
 * A worktree add leaves submodule directories empty, so a fork materializes them before it reports success. The parent's
 * checkout is lent to the clone as a reference repository, because a submodule at a locally committed, unpushed
 * revision has no other object store to come from.
 */
function materializeSubmodules(root, location, store) {
    const names = new Map(declaredSubmodules(location).map(([name, path]) => [path, name]));
    for (const [path] of capturedGitlinks(location)) {
        const source = moduleSource(root, store, names.get(path), path);
        // `--checkout` overrides a `submodule.<name>.update` strategy such as `none`, which would skip the module silently.
        const reference = source === undefined ? [] : ['--reference', source];
        git(location, ['submodule', 'update', '--init', '--checkout', ...reference, '--', path]);
        // The nested modules are materialized whether or not this module had a parent to borrow from: their own origin may
        // still carry them.
        if (source !== undefined)
            retainBorrowedObjects(join(location, path));
        const module = join(location, path);
        const parent = join(root, path);
        const nested = existsSync(join(parent, '.git')) ? moduleStore(parent) : (source ?? moduleStore(module));
        materializeSubmodules(parent, module, nested);
    }
}
/** The parent's copy of a module: its checkout, or the store a `git submodule deinit` leaves behind. */
function moduleSource(root, store, name, path) {
    if (existsSync(join(root, path, '.git')))
        return join(root, path);
    if (name === undefined)
        return undefined;
    const retained = join(store, 'modules', name);
    return existsSync(join(retained, 'objects')) ? retained : undefined;
}
/** The directory that holds a checkout's submodule stores below `modules/`. */
function moduleStore(location) {
    return resolve(location, git(location, ['rev-parse', '--git-path', '.']));
}
/**
 * A `--reference` clone borrows the parent's objects through an alternates file, which the parent may reset or prune
 * while the branch lives. Repacking copies the borrowed objects into the module's own store, and the alternates file
 * goes with the borrowing.
 */
function retainBorrowedObjects(module) {
    const alternates = resolve(module, git(module, ['rev-parse', '--git-path', 'objects/info/alternates']));
    if (!existsSync(alternates))
        return;
    git(module, ['repack', '-a', '-d', '-q']);
    rmSync(alternates, { force: true });
}
/**
 * The names and paths a checkout's captured `.gitmodules` declares, read from the tree like the snapshot does. A
 * deinitialized module has no working tree left, so its reads go through the module's retained git directory.
 */
function declaredSubmodules(location, commit = 'HEAD', gitDir) {
    try {
        const args = ['config', '--blob', `${commit}:.gitmodules`, '--get-regexp', '^submodule\..*\.path$'];
        const output = gitDir
            ? git(gitDir, ['--git-dir', gitDir, '--work-tree', gitDir, ...args])
            : git(location, args);
        return output
            .split('\n')
            .map((line) => {
            const space = line.indexOf(' ');
            return [line.slice('submodule.'.length, space - '.path'.length), line.slice(space + 1)];
        })
            .filter(([, path]) => path.length > 0);
    }
    catch {
        return [];
    }
}
/** The gitlinks a checkout's capture commit carries, as `[path, commit]`. */
function capturedGitlinks(location, commit = 'HEAD', gitDir) {
    const output = gitDir
        ? git(gitDir, ['--git-dir', gitDir, '--work-tree', gitDir, 'ls-tree', '-r', '-z', commit])
        : git(location, ['ls-tree', '-r', '-z', commit]);
    return output
        .split('\0')
        .filter((entry) => entry.startsWith('160000 '))
        .map((entry) => {
        const tab = entry.indexOf('\t');
        return [entry.slice(tab + 1), (entry.slice(0, tab).split(' ')[2] ?? '')];
    })
        .filter(([, commit]) => commit.length > 0);
}
/**
 * Pins the module commits a snapshot captured in the module's own object store: the superproject's shadow commit keeps
 * only the gitlink, so a parent reset and prune could drop the module commit before the first fork. Returns the pins,
 * which the snapshot record carries so the last holder can drop them, and walks nested modules the same way.
 */
function pinModuleCommits(root, tree, repoGitDir, store, modulePrefix, readGitDir) {
    const names = new Map(declaredSubmodules(root, tree, readGitDir).map(([name, path]) => [path, name]));
    const pins = [];
    for (const [path, commit] of capturedGitlinks(root, tree, readGitDir)) {
        const source = moduleSource(root, store, names.get(path), path);
        if (source === undefined)
            continue;
        const module = canonicalPath(moduleGitDir(source));
        const pinStore = relative(canonicalPath(repoGitDir), module);
        if (resolveModuleStore(repoGitDir, pinStore) === undefined)
            continue;
        git(repoGitDir, ['--git-dir', module, '--work-tree', module, 'update-ref', `${modulePrefix}${commit}`, commit]);
        pins.push({ store: pinStore, commit });
        // Nested declarations and gitlinks live in the module's own git directory, which survives a deinitialized checkout.
        pins.push(...pinModuleCommits(join(root, path), `${commit}^{tree}`, repoGitDir, module, modulePrefix, module));
    }
    return pins;
}
/** Deletes one module pin through the repository's own module stores; returns whether the pin is gone from the queue. */
function removeModulePin(repoGitDir, modulePrefix, pin) {
    const module = resolveModuleStore(repoGitDir, pin.store);
    // A store outside this repository's modules is never touched; dropping it from the queue keeps it retryable no more.
    if (module === undefined)
        return true;
    try {
        git(repoGitDir, ['--git-dir', module, '--work-tree', module, 'update-ref', '-d', `${modulePrefix}${pin.commit}`]);
        return true;
    }
    catch {
        return false;
    }
}
/** Drops the pins no remaining snapshot needs; a pin that cannot be dropped costs only retention. */
function unpinModuleCommits(repoGitDir, modulePrefix, pins, keep) {
    for (const pin of pins) {
        if (keep.has(pinKey(pin)))
            continue;
        removeModulePin(repoGitDir, modulePrefix, pin);
    }
}
/** Queues the pins a gone snapshot no longer keeps, without duplicating queued deletions. */
function queueModulePinRemovals(registry, pins) {
    const keep = keptModulePins(Object.values(registry.snapshots));
    for (const pin of pins) {
        if (keep.has(pinKey(pin)))
            continue;
        if (registry.pending_module_pin_removals.some((queued) => pinKey(queued) === pinKey(pin)))
            continue;
        registry.pending_module_pin_removals.push(pin);
    }
}
/**
 * Deletes the queued module pins whose snapshots are gone. A failed deletion (a stale ref lock, say) stays queued for
 * the next command; a pin a live snapshot needs again is left alone and dropped from the queue. Returns whether the
 * queue changed.
 */
function flushPendingModulePinRemovals(repoGitDir, modulePrefix, registry) {
    const keep = keptModulePins(Object.values(registry.snapshots));
    let changed = false;
    registry.pending_module_pin_removals = registry.pending_module_pin_removals.filter((pin) => {
        if (keep.has(pinKey(pin))) {
            changed = true;
            return false;
        }
        if (removeModulePin(repoGitDir, modulePrefix, pin)) {
            changed = true;
            return false;
        }
        return true;
    });
    return changed;
}
/** How one pin is matched across the records that still hold a snapshot. */
function pinKey(pin) {
    return `${pin.store}\0${pin.commit}`;
}
/** The pins a set of snapshot records still needs. */
function keptModulePins(records) {
    const keep = new Set();
    for (const record of records)
        for (const pin of record.module_pins)
            keep.add(pinKey(pin));
    return keep;
}
/** The git directory a module store is written through, whether it is a checkout or a deinitialized store. */
function moduleGitDir(source) {
    return existsSync(join(source, '.git')) ? moduleStore(source) : source;
}
/**
 * Whether a module checkout differs from its captured commit. A temporary index seeded from the commit tree has no
 * assume-unchanged or skip-worktree flags, so `git status` cannot let an edited file marked `--assume-unchanged` pass
 * as clean; skip-worktree flags are copied from the real index so a sparse checkout's absent files are not deletions.
 */
function moduleHasChanges(checkout, tree) {
    const tmpDir = mkdtempSync(join(tmpdir(), 'omc-sandbox-module-index-'));
    try {
        const env = { ...process.env, GIT_INDEX_FILE: join(tmpDir, 'index') };
        git(checkout, ['read-tree', tree], { env });
        const skipped = [];
        for (const entry of git(checkout, ['ls-files', '-v', '-z']).split('\0')) {
            if (entry.length >= 3 && entry[1] === ' ' && entry[0].toUpperCase() === 'S')
                skipped.push(entry.slice(2));
        }
        if (skipped.length > 0) {
            git(checkout, ['update-index', '--skip-worktree', '-z', '--stdin'], { env, input: `${skipped.join('\0')}\0` });
        }
        return git(checkout, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], { env }).length > 0;
    }
    finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
}
/**
 * The gitlinks of a captured tree whose working tree differs from the captured commit. A filesystem-only snapshot keeps
 * the gitlink, so a fork would restore the committed content and not these changes. The tree is what decides, not the
 * real index: a module added but not staged is still captured by the checkpoint's own staging.
 */
function dirtySubmodules(root, tree, gitDir, prefix = '') {
    const dirty = [];
    for (const [path, commit] of capturedGitlinks(root, tree, gitDir)) {
        const checkout = join(root, path);
        if (!existsSync(join(checkout, '.git')))
            continue;
        // A module's own ignore policy for a nested module must not hide changes the snapshot cannot capture.
        if (moduleHasChanges(checkout, `${commit}^{tree}`))
            dirty.push(`${prefix}${path}`);
        // Git does not propagate the override into nested status subprocesses, so check every captured module itself.
        dirty.push(...dirtySubmodules(checkout, `${commit}^{tree}`, moduleStore(checkout), `${prefix}${path}/`));
    }
    return dirty;
}
/**
 * Deletes the queued retention refs of snapshots whose last holder is gone. A deletion that fails (a stale ref lock,
 * say) stays queued, so the next sandbox command retries it; a ref a live record holds again is left alone. Returns
 * whether anything was deleted.
 */
function flushPendingRefRemovals(gitDir, registry, refPrefix) {
    let removed = false;
    registry.pending_ref_removals = registry.pending_ref_removals.filter((nativeRef) => {
        // A snapshot taken again with the same tree holds this ref: its queued deletion is cancelled.
        if (registry.snapshots[nativeRef])
            return false;
        try {
            gitInDir(gitDir, ['update-ref', '-d', `${refPrefix}${nativeRef}`]);
            removed = true;
            return false;
        }
        catch {
            return true;
        }
    });
    return removed;
}
/** Whether the checkout at `location` belongs to this repository; a shared workspace `.omc/` holds several. */
function isOwnWorktree(gitDir, location) {
    try {
        const other = realpathSync(resolve(location, git(location, ['rev-parse', '--git-common-dir'])));
        return gitDir === other;
    }
    catch {
        return false;
    }
}
/**
 * The registry file is a file on disk that anything may edit, so a location it names is checked before it is removed.
 * `git worktree remove --force` follows a link at the location and deletes its target, so a location that is a symlink,
 * or that resolves anywhere but its own entry under the sandboxes directory, is refused rather than passed to git.
 */
function assertRemovableBranchLocation(gitDir, sandboxesRoot, branchIsolationId, location) {
    const unsafe = (detail) => new SandboxError('unsafe_branch_location', `branch ${branchIsolationId} is recorded at ${location}, ${detail}; not removing it`);
    if (!isInside(sandboxesRoot, location))
        throw unsafe(`outside ${sandboxesRoot}`);
    // The location must be this branch's own entry: an edited registry can name another sandbox in a shared workspace.
    if (location !== join(sandboxesRoot, branchIsolationId))
        throw unsafe(`which is not this branch's entry under ${sandboxesRoot}`);
    // A location deleted by hand has nothing to resolve; its registration is removed by path instead.
    const stats = lstatSync(location, { throwIfNoEntry: false });
    if (!stats)
        return;
    if (stats.isSymbolicLink())
        throw unsafe('which is a symlink');
    let realLocation;
    let realRoot;
    try {
        realLocation = realpathSync(location);
        realRoot = realpathSync(sandboxesRoot);
    }
    catch (error) {
        throw unsafe(`which cannot be resolved (${error.message})`);
    }
    // A junction on Windows is no symlink to lstat, so the resolved path is what decides: the location must resolve to
    // its own entry under the resolved sandboxes directory and nowhere else.
    if (realLocation !== join(realRoot, branchIsolationId)) {
        throw unsafe(`which resolves to ${realLocation}, not to its own entry under ${realRoot}`);
    }
    // A shared workspace `.omc/` holds the checkouts of several repositories: only this repository's may be removed.
    if (!isOwnWorktree(gitDir, realLocation))
        throw unsafe('which belongs to another repository');
}
function descendantWorktrees(gitDir, parent) {
    const live = [];
    // Records are separated by a blank line. A record git marks prunable whose directory is gone is no live worktree.
    for (const record of gitInDir(gitDir, ['worktree', 'list', '--porcelain']).split('\n\n')) {
        const lines = record.split('\n');
        const line = lines.find((entry) => entry.startsWith('worktree '));
        if (!line)
            continue;
        const path = line.slice('worktree '.length);
        if (lines.some((entry) => entry.startsWith('prunable')) && !existsSync(path))
            continue;
        if (isInsideResolved(parent, path))
            live.push(path);
    }
    return live;
}
/** Whether the checkouts' registries share their directory with other checkouts: OMC_STATE_DIR or a workspace marker decides. */
function hasSharedStateRoot(location) {
    return Boolean(process.env.OMC_STATE_DIR) || findWorkspaceRoot(location) !== null;
}
/** Whether the registry file at `path` may hold snapshots. A missing file holds none; an unreadable or unparsable one may. */
function holdsSnapshots(path) {
    let text;
    try {
        text = readRegularFile(path);
    }
    catch (error) {
        // A registry that is not a regular file (a FIFO, a directory) or cannot be read may hold a snapshot.
        return error.code !== 'ENOENT';
    }
    try {
        const registry = JSON.parse(text);
        return !registry.snapshots || Object.keys(registry.snapshots).length > 0;
    }
    catch {
        // An unparsable registry may hold a snapshot, so treat it as occupied.
        return true;
    }
}
/**
 * What still holds snapshots under a branch: deleting the branch would strand their refs. Without a shared state root a
 * checkout's provider writes its registry under the branch's own `.omc/state/sandbox`, which is read whole, so git is not
 * asked about the checkouts. A checkout with its own workspace marker writes under its own `.omc` instead, so the
 * registries of the checkouts that still have a `.git` are also asked for by path. A checkout without `.git` is skipped:
 * git would answer for the enclosing repository. A shared state root holds the registries of other checkouts too, and a
 * registry records no root path to match them by, so there the registries are asked for by the checkouts' paths, and the
 * module stores under the branch's git directory are scanned as well: a deinitialized checkout has no path left to ask,
 * and its module store keeps the retention refs of the snapshots it took.
 */
function heldSnapshots(commonDir, location) {
    const held = { registries: [], stores: [] };
    if (!existsSync(location))
        return held;
    const candidates = new Set();
    if (hasSharedStateRoot(location)) {
        for (const checkout of branchCheckouts(location))
            candidates.add(registryPathFor(checkout));
        const gitDir = branchGitDir(commonDir, location);
        if (gitDir !== undefined) {
            for (const store of moduleStoresUnder(join(gitDir, 'modules'))) {
                if (holdsRetentionRefs(gitDir, store))
                    held.stores.push(store);
            }
        }
    }
    else {
        const dir = join(location, OmcPaths.STATE, 'sandbox');
        for (const name of registryNames(dir))
            candidates.add(join(dir, name));
        for (const checkout of branchCheckouts(location)) {
            if (existsSync(join(checkout, '.git')))
                candidates.add(registryPathFor(checkout));
        }
    }
    held.registries = [...candidates].filter((path) => holdsSnapshots(path));
    return held;
}
/** The names of the registry files in `dir`; a missing directory holds none. */
function registryNames(dir) {
    let names;
    try {
        names = readdirSync(dir);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return [];
        throw new SandboxError('registry_invalid', `cannot read ${dir}: ${error.message}`);
    }
    return names.filter((name) => /^registry-.+\.json$/.test(name));
}
/** The git directory of a branch's checkout, whose `modules/` holds the stores of its submodules, or undefined when none names it. */
function branchGitDir(commonDir, location) {
    if (existsSync(join(location, '.git')))
        return moduleStore(location);
    // Without a `.git`, `rev-parse` would name the enclosing repository: the admin directory is matched by the `gitdir` file.
    const admins = join(commonDir, 'worktrees');
    if (!existsSync(admins))
        return undefined;
    const checkout = realpathSync(location);
    for (const name of readdirSync(admins)) {
        const admin = join(admins, name);
        try {
            if (realpathSync(dirname(readRegularFile(join(admin, 'gitdir')).trim())) === checkout)
                return admin;
        }
        catch {
            // An admin directory without a readable `gitdir` file names no checkout.
        }
    }
    return undefined;
}
/** The module stores below `modulesDir`, nested ones included; a submodule name with slashes nests its store in directories. */
function moduleStoresUnder(modulesDir) {
    if (!existsSync(modulesDir))
        return [];
    const stores = [];
    for (const entry of readdirSync(modulesDir, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        const path = join(modulesDir, entry.name);
        if (existsSync(join(path, 'HEAD')) && existsSync(join(path, 'objects'))) {
            stores.push(path, ...moduleStoresUnder(join(path, 'modules')));
        }
        else {
            stores.push(...moduleStoresUnder(path));
        }
    }
    return stores;
}
/** Whether a module store holds a retention ref of a snapshot or a module pin, under either prefix. */
function holdsRetentionRefs(gitDir, store) {
    const refs = git(gitDir, [
        '--git-dir',
        store,
        '--work-tree',
        store,
        'for-each-ref',
        '--count=1',
        '--format=%(refname)',
        'refs/omc/sandbox',
        'refs/omc/sandboxes',
    ]);
    return refs !== '';
}
/** The held snapshots' locations for the refusal: the registries' directories in full, and the module stores. */
function describeHeld(held) {
    const parts = [];
    const dirs = [...new Set(held.registries.map((path) => dirname(path)))];
    if (dirs.length > 0)
        parts.push(`registries in ${dirs.join(', ')}`);
    if (held.stores.length > 0)
        parts.push(`module stores ${held.stores.join(', ')}`);
    return parts.join('; ');
}
/**
 * The toplevel of the branch root and of each submodule checked out in it, nested ones included. A directory without its
 * own `.git` is no repository: git would answer for the enclosing one, so it is read by its own path and its submodules
 * are not asked about. An interrupted removal leaves such a directory behind.
 */
function branchCheckouts(location) {
    if (!existsSync(join(location, '.git')))
        return [canonicalPath(location)];
    const checkouts = [repoToplevel(location)];
    for (const path of checkedOutSubmodules(location))
        checkouts.push(...branchCheckouts(join(location, path)));
    return checkouts;
}
/**
 * The paths of the gitlinks in a checkout's index that are checked out. The index lists them whether or not `.gitmodules`
 * declares them, and `git submodule status` would miss the undeclared ones and any path it cannot parse. A deinitialized
 * submodule has no `.git` left, so it is skipped.
 */
function checkedOutSubmodules(location) {
    return git(location, ['ls-files', '-s', '-z'])
        .split('\0')
        .filter((entry) => entry.startsWith('160000 '))
        .map((entry) => entry.slice(entry.indexOf('\t') + 1))
        .filter((path) => existsSync(join(location, path, '.git')));
}
/** Linked worktrees of the repository other than the main one. One inside the tree is a nested repository a snapshot cannot record. */
function linkedWorktrees(root) {
    return git(root, ['worktree', 'list', '--porcelain'])
        .split('\n')
        .filter((line) => line.startsWith('worktree '))
        .map((line) => line.slice('worktree '.length).replace(/\r$/, ''))
        .filter((path) => canonicalPath(path) !== canonicalPath(root));
}
export function createLocalWorktreeProvider(cwd, options = {}) {
    const gitTimeoutMs = options.gitTimeoutMs ?? envGitTimeoutMs();
    const root = withGitTimeout(gitTimeoutMs, () => repoToplevel(cwd));
    const registryKey = registryKeyFor(root);
    const registryPath = registryPathFor(root);
    const refPrefix = retentionRefPrefix(registryKey);
    const modulePrefix = moduleRefPrefix(registryKey);
    const sandboxesRoot = resolveOmcPath('sandboxes', root);
    const repoGitDir = withGitTimeout(gitTimeoutMs, () => moduleStore(root));
    const gitCommonDir = withGitTimeout(gitTimeoutMs, () => commonGitDir(root));
    // The sandbox's own files, and the checkouts under .claude/worktrees, must not enter a snapshot: a fork would restore
    // them into the branch, and a nested checkout cannot be captured. A path below a symlinked state directory is excluded
    // at the symlink, which git accepts and a path below it would not.
    const ownPaths = [
        ...new Set([
            sandboxesRoot,
            dirname(registryPath),
            ...linkedWorktrees(root),
            // A symlinked .claude is kept in snapshots and forks as on dev: excluding .claude/worktrees would exclude the link.
            ...(lstatSync(join(root, '.claude'), { throwIfNoEntry: false })?.isSymbolicLink()
                ? []
                : [join(root, CLAUDE_WORKTREES)]),
        ]
            .filter((path) => isInside(root, path))
            .map((path) => exclusionPath(root, relative(root, path).split(sep).join('/')))),
    ];
    const load = () => readRegistry(registryPath);
    const save = (registry) => writeRegistry(registryPath, registry);
    /** Runs one read-modify-write of the registry under its lock, so concurrent sandbox commands do not lose updates. */
    const update = (mutate) => withFileLockSync(lockPathFor(registryPath), () => mutate(load()), { timeoutMs: REGISTRY_LOCK_TIMEOUT_MS });
    return {
        id: 'local_worktree',
        peakTier: 'filesystem_only',
        snapshot(handle, request) {
            assertSnapshotRequest(handle, request.target_tier, 'filesystem_only');
            // The checkpoint and the registry entry that holds it are made under the registry lock. An unchanged tree gives
            // the same shadow commit, so a release that ran between the two could delete that very ref, and the update would
            // then register a snapshot whose commit no longer exists.
            return withGitTimeout(gitTimeoutMs, () => update((registry) => {
                // A nested repository is recorded, not skipped: the checks below refuse what a fork cannot restore. The OMC state
                // directory is kept, so a fork restores the state the run left behind, uncommitted changes included.
                let shortId;
                try {
                    shortId = createCheckpoint(root, `sandbox:${handle.sandbox_id}`, {
                        exclude: ownPaths,
                        refPrefix,
                        gitTimeoutMs,
                        nested: 'record',
                        includeOmcState: true,
                    });
                }
                catch (error) {
                    if (error instanceof UnbornNestedRepositoryError) {
                        throw new SandboxError('embedded_repository', `nested repository ${error.path} has no commit checked out, so a fork cannot restore it`);
                    }
                    throw error;
                }
                const nativeRef = git(root, ['rev-parse', '--verify', `${shortId}^{commit}`]);
                // An unchanged tree gives the same shadow commit, so the record may already exist with its branch holders.
                const existing = registry.snapshots[nativeRef];
                let modulePins = [];
                try {
                    const tree = git(root, ['rev-parse', `${nativeRef}^{tree}`]);
                    // A fork restores only the committed gitlink of a submodule, so a snapshot of a module with local changes
                    // would report a filesystem it never captured.
                    const dirty = dirtySubmodules(root, tree);
                    if (dirty.length > 0) {
                        throw new SandboxError('submodule_dirty', `submodule ${dirty[0]} has uncommitted changes, which a filesystem-only snapshot cannot capture`);
                    }
                    const embedded = embeddedRepositories(root, tree);
                    if (embedded.length > 0) {
                        throw new SandboxError('embedded_repository', `nested repository ${embedded[0]} is not a declared submodule, so a fork cannot restore it`);
                    }
                    modulePins = pinModuleCommits(root, tree, repoGitDir, repoGitDir, modulePrefix);
                    const descriptor = {
                        snapshot_id: shortId,
                        parent_sandbox_id: handle.sandbox_id,
                        fidelity_tier: 'filesystem_only',
                        rootfs_digest: tree,
                        byte_size: treeByteSize(root, tree),
                    };
                    if (existing) {
                        if (!existing.holders.includes(PARENT_HOLDER))
                            existing.holders.push(PARENT_HOLDER);
                    }
                    else {
                        registry.snapshots[nativeRef] = {
                            provider_id: 'local_worktree',
                            native_ref: nativeRef,
                            descriptor,
                            holders: [PARENT_HOLDER],
                            module_pins: modulePins,
                        };
                    }
                    // A snapshot taken again holds this ref, so a deletion queued earlier is cancelled.
                    registry.pending_ref_removals = registry.pending_ref_removals.filter((ref) => ref !== nativeRef);
                    const keep = keptModulePins(Object.values(registry.snapshots));
                    registry.pending_module_pin_removals = registry.pending_module_pin_removals.filter((pin) => !keep.has(pinKey(pin)));
                    save(registry);
                    return descriptor;
                }
                catch (error) {
                    // This call published the ref: no record holds it when the registry write failed, and nothing else would ever
                    // delete it. A record that was already there keeps the holders it had, so its ref stays.
                    if (!existing) {
                        // The attempted record is only in memory: leaving it in the cleanup view would let its own gitlinks keep
                        // the pins this call just took.
                        delete registry.snapshots[nativeRef];
                        try {
                            git(root, ['update-ref', '-d', `${refPrefix}${nativeRef}`]);
                        }
                        catch {
                            // The failure to report is the registration's.
                        }
                        unpinModuleCommits(repoGitDir, modulePrefix, modulePins, keptModulePins(Object.values(registry.snapshots)));
                    }
                    throw error;
                }
            }));
        },
        fork(snapshotId) {
            return withGitTimeout(gitTimeoutMs, () => update((registry) => {
                const found = findSnapshot(registry, snapshotId);
                if (!found)
                    throw new SandboxError('snapshot_not_found', `unknown snapshot "${snapshotId}"`);
                const branchIsolationId = randomBytes(6).toString('hex');
                const location = join(sandboxesRoot, branchIsolationId);
                const achieved = 'filesystem_only';
                const snapshot_id = found.record.descriptor.snapshot_id;
                try {
                    // The add is inside the try too: a `post-checkout` hook that fails leaves the worktree registered and
                    // populated while `git worktree add` exits nonzero, and nothing else would ever remove that checkout.
                    // The branch must hold every file the snapshot captured, so the parent's sparse patterns are not applied to
                    // it: a file outside the parent's cone, materialized and edited, is in the snapshot tree but would be left
                    // out of a sparse checkout here.
                    git(root, ['-c', 'core.sparseCheckout=false', 'worktree', 'add', '--detach', location, found.ref]);
                    materializeSubmodules(root, location, moduleStore(root));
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
                }
                catch (error) {
                    // The branch never reached the registry, so nothing else would ever remove its worktree.
                    try {
                        removeBranchWorktree(gitCommonDir, location);
                    }
                    catch {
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
            }));
        },
        destroy(branchIsolationId) {
            return withGitTimeout(gitTimeoutMs, () => update((registry) => {
                // hasOwn: an id such as `__proto__` must not resolve to an inherited property.
                const branch = Object.hasOwn(registry.branches, branchIsolationId) ? registry.branches[branchIsolationId] : undefined;
                if (!branch) {
                    // A removal that failed earlier is retried here, also when there is no branch left to remove.
                    const pinsChanged = flushPendingModulePinRemovals(repoGitDir, modulePrefix, registry);
                    if (flushPendingRefRemovals(gitCommonDir, registry, refPrefix) || pinsChanged)
                        save(registry);
                    return false;
                }
                // The location comes from the registry file: never remove a path outside the sandboxes directory, and never
                // follow a symlink out of it.
                assertRemovableBranchLocation(gitCommonDir, sandboxesRoot, branchIsolationId, branch.location);
                const descendants = descendantWorktrees(gitCommonDir, branch.location);
                if (descendants.length > 0) {
                    throw new SandboxError('branch_has_descendants', `branch ${branchIsolationId} contains live worktrees: ${descendants.join(', ')}; destroy them first`);
                }
                const held = heldSnapshots(gitCommonDir, branch.location);
                if (held.registries.length + held.stores.length > 0) {
                    throw new SandboxError('branch_has_snapshots', `branch ${branchIsolationId} contains snapshots still held (${describeHeld(held)}); restore their checkouts before release (git submodule update --init in the branch, or git worktree repair where a .git is gone), then release them`);
                }
                removeBranchWorktree(gitCommonDir, branch.location);
                delete registry.branches[branchIsolationId];
                const gone = dropHolder(registry, branch.snapshot_ref, branchHolder(branchIsolationId));
                if (gone) {
                    registry.pending_ref_removals.push(gone.native_ref);
                    queueModulePinRemovals(registry, gone.module_pins);
                }
                // The record is gone before the ref is: a deletion git refuses stays queued for the next command.
                save(registry);
                const pinsChanged = flushPendingModulePinRemovals(repoGitDir, modulePrefix, registry);
                if (flushPendingRefRemovals(gitCommonDir, registry, refPrefix) || pinsChanged)
                    save(registry);
                return true;
            }));
        },
        release(snapshotId) {
            return withGitTimeout(gitTimeoutMs, () => update((registry) => {
                const found = findSnapshot(registry, snapshotId);
                const released = found?.record.holders.includes(PARENT_HOLDER) ?? false;
                const gone = released && found ? dropHolder(registry, found.ref, PARENT_HOLDER) : undefined;
                if (gone) {
                    registry.pending_ref_removals.push(gone.native_ref);
                    queueModulePinRemovals(registry, gone.module_pins);
                }
                if (released)
                    save(registry);
                const pinsChanged = flushPendingModulePinRemovals(repoGitDir, modulePrefix, registry);
                if (flushPendingRefRemovals(gitCommonDir, registry, refPrefix) || pinsChanged)
                    save(registry);
                return released;
            }));
        },
        list() {
            return listProvider(load(), 'local_worktree');
        },
    };
}
