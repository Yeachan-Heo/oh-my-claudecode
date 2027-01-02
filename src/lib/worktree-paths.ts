/**
 * Worktree Path Enforcement
 *
 * Provides strict path validation and resolution for .omc/ paths,
 * ensuring all operations stay within the worktree boundary.
 *
 * Supports OMC_STATE_DIR environment variable for centralized state storage.
 * When set, state is stored at $OMC_STATE_DIR/{project-identifier}/ instead
 * of {worktree}/.omc/. This preserves state across worktree deletions.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, readSync, realpathSync, readdirSync, writeFileSync, unlinkSync, statSync } from 'fs';
import { createHash } from 'crypto';
import { homedir, tmpdir } from 'os';
import { resolve, normalize, relative, sep, join, isAbsolute, basename, dirname } from 'path';
import { pathToFileURL } from 'url';
import { openRegularFile, readRegularFile } from '../../scripts/lib/regular-file.mjs';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { isHomeOrFilesystemRoot } from '../../scripts/lib/memory-project.mjs';
import { memoryStateRoot } from './memory-location.js';
import type { WorkspaceCopy } from './workspace-copies.js';
import { trustedDirectory } from './trusted-directory.js';

/**
 * Workspace marker filename. A directory containing this file is treated as
 * the OMC anchor regardless of git status — enables multi-repo workspaces
 * where the parent dir is not itself a git repo (issue: bidchex-repos style).
 *
 * The marker can be empty or a JSON file with optional fields:
 *   { "id": "stable-workspace-identifier" }
 *
 * Resolution order in getOmcRoot(): OMC_STATE_DIR > workspace marker > git > cwd.
 */
export const WORKSPACE_MARKER = '.omc-workspace';

/** Standard .omc subdirectories */
export const OmcPaths = {
  ROOT: '.omc',
  STATE: '.omc/state',
  PLANS: '.omc/plans',
  LOGS: '.omc/logs',
  SKILLS: '.omc/skills',
} as const;

/**
 * LRU cache for worktree root lookups to avoid repeated git subprocess calls.
 * Bounded to MAX_WORKTREE_CACHE_SIZE entries to prevent memory growth when
 * alternating between many different cwds (cache thrashing).
 */
const MAX_WORKTREE_CACHE_SIZE = 8;
interface GitTopLevelCacheEntry {
  root: string;
  metadataDir: string;
  metadataSignature: string;
  topologySignature: string;
  environmentSignature: string;
}

interface StateRootCacheEntry {
  root: string | null;
  metadataSignature: string | null;
  topologySignature: string;
  environmentSignature: string;
}

const worktreeCacheMap = new Map<string, StateRootCacheEntry>();

/** Positive Git roots used by state/path construction; security callers probe fresh. */
const gitTopLevelCacheMap = new Map<string, GitTopLevelCacheEntry>();
/** LRU cache for outermost superproject root lookups, including negative results. */
const superprojectCacheMap = new Map<string, StateRootCacheEntry>();
const canonicalWorkingDirectoryRoots = new WeakMap<object, { providedRoot: string; trustedRoot: string }>();

const GIT_PROBE_ENVIRONMENT_KEYS = [
  'PATH',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_EXEC_PATH',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_INDEX_FILE',
  'HOME',
  'XDG_CONFIG_HOME',
] as const;

const MAX_GIT_MARKER_BYTES = 4096;

function gitProbeEnvironmentSignature(): string {
  const fixedEntries = GIT_PROBE_ENVIRONMENT_KEYS
    .map((key) => JSON.stringify([key, process.env[key] !== undefined, process.env[key] ?? '']));
  const dynamicEntries = Object.keys(process.env)
    .filter((key) => /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key))
    .sort()
    .map((key) => JSON.stringify([key, process.env[key] !== undefined, process.env[key] ?? '']));
  return [...fixedEntries, ...dynamicEntries].join('\0');
}

/**
 * LRU cache for workspace marker lookups.
 */
const workspaceCacheMap = new Map<string, string | null>();

/**
 * Parsed `.omc-workspace` marker. Every field is optional; a marker with only `id` stays valid.
 */
export interface WorkspaceMarkerConfig {
  id?: string;
  /** Folder names, relative to the marker folder, of the repositories a task copies. */
  repos?: string[];
  /** Task folder last created in this workspace, with the copies it holds. */
  task?: {
    schemaVersion: 1;
    name: string;
    workspaceRoot: string;
    createdAt: string;
    copies: WorkspaceCopy[];
  };
}

/**
 * Walk up from the given directory looking for a WORKSPACE_MARKER file.
 * Returns the directory containing the marker, or null if none found before
 * reaching the filesystem root or the user's home directory.
 *
 * Walking stops at the home directory to prevent accidentally treating a
 * stray marker in $HOME or above as a workspace anchor.
 *
 * @param env - The environment OMC_DISABLE_MULTIREPO is read from (default: the process environment)
 */
export function findWorkspaceRoot(startDir?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.OMC_DISABLE_MULTIREPO === '1') return null;
  const effectiveStart = startDir || trustedDirectory();
  let current: string;
  try {
    current = resolve(effectiveStart);
  } catch {
    return null;
  }

  if (workspaceCacheMap.has(current)) {
    const cached = workspaceCacheMap.get(current) ?? null;
    workspaceCacheMap.delete(current);
    workspaceCacheMap.set(current, cached);
    return cached;
  }

  // Compare canonical paths: a $HOME reached through a symlink is still $HOME.
  const home = (() => {
    try {
      const path = resolve(homedir());
      try { return realpathSync(path); } catch { return path; }
    } catch { return null; }
  })();

  let cursor = current;
  let result: string | null = null;
  while (true) {
    // Stop before scanning $HOME (or above) so a stray ~/.omc-workspace does
    // not collapse unrelated repos under home into one shared state root.
    if (home && (cursor === home || sameCanonicalPath(cursor, home))) break;
    if (existsSync(join(cursor, WORKSPACE_MARKER))) {
      result = cursor;
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  if (workspaceCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = workspaceCacheMap.keys().next().value;
    if (oldest !== undefined) workspaceCacheMap.delete(oldest);
  }
  workspaceCacheMap.set(current, result);
  return result;
}

/**
 * Read optional workspace marker config (id override). Returns {} when the
 * marker is empty or unparseable — callers should not throw on config errors.
 */
export function readWorkspaceMarkerConfig(workspaceRoot: string): WorkspaceMarkerConfig {
  try {
    const raw = readRegularFile(join(workspaceRoot, WORKSPACE_MARKER)).trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as WorkspaceMarkerConfig;
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * If `cwd` is inside a git submodule, return the outermost superproject working
 * tree; otherwise return null. A submodule is a full git repo, so
 * `git rev-parse --show-toplevel` stops at the submodule and `.omc/` would be
 * created there instead of at the monorepo root (#3349). Climbing via
 * `--show-superproject-working-tree` anchors state to the superproject, walking
 * up through nested submodules until no superproject remains.
 */
function isDefinitiveNonGitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { status, stderr } = error as { status?: unknown; stderr?: unknown };
  if (status !== 128) return false;
  const output =
    typeof stderr === 'string'
      ? stderr
      : Buffer.isBuffer(stderr)
        ? stderr.toString()
        : '';
  return /not a git repository/i.test(output);
}

export function resolveSuperprojectRoot(cwd: string): string | null {
  const cacheKey = resolve(cwd);
  if (superprojectCacheMap.has(cacheKey)) {
    const cached = superprojectCacheMap.get(cacheKey)!;
    if (isStateRootCacheEntryValid(cacheKey, cached)) {
      superprojectCacheMap.delete(cacheKey);
      superprojectCacheMap.set(cacheKey, cached);
      return cached.root;
    }
    superprojectCacheMap.delete(cacheKey);
  }

  let anchor: string | null = null;
  let probeCwd = cacheKey;
  // Without an enclosing repository there is no superproject to find, so the
  // answer is known without a git process (about 80 ms a call on Windows).
  let completed = cannotHaveSuperproject(cacheKey);
  // Bounded by submodule nesting depth; guard against pathological loops.
  for (let depth = 0; !completed && depth < 32; depth++) {
    let superRoot: string;
    try {
      superRoot = execFileSync('git', ['rev-parse', '--show-superproject-working-tree'], {
        cwd: probeCwd,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 5000,
        // Force English error text so isDefinitiveNonGitError's stderr match is
        // locale-independent (localized git output otherwise fails to match
        // and mis-classifies a plain "not a repository" as a generic failure).
        env: { ...process.env, LC_ALL: 'C' },
      }).trim();
    } catch (error) {
      completed = depth === 0 && isDefinitiveNonGitError(error);
      break;
    }
    if (!superRoot) {
      completed = true;
      break;
    }
    anchor = superRoot;
    probeCwd = superRoot;
  }

  if (completed) {
    if (superprojectCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
      const oldest = superprojectCacheMap.keys().next().value;
      if (oldest !== undefined) superprojectCacheMap.delete(oldest);
    }
    superprojectCacheMap.set(cacheKey, createStateRootCacheEntry(cacheKey, anchor));
  }
  return anchor;
}

// ============================================================================
// NON-GIT STATE ANCHORING (#3873)
// ============================================================================

const SENSITIVE_DIR_BASENAMES = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.gcloud', '.kube', 'ssh', '.pki',
  '.config', '.claude', '.claude.json', '.codex', '.gemini', '.cursor',
  '.vscode', '.ollama', '.docker', '.npm', '.cache', '.local',
  'desktop', 'documents', 'downloads', 'pictures', 'photos', 'music',
  'movies', 'videos', 'public', 'library',
]);

function sensitiveAbsoluteRoots(): string[] {
  const roots: string[] = [];
  const temp = (() => { try { return resolve(tmpdir()); } catch { return null; } })();
  if (temp) roots.push(temp);
  if (process.platform === 'win32') {
    const home = (() => { try { return resolve(homedir()); } catch { return null; } })();
    roots.push('C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData');
    const drive = (home && /^[a-zA-Z]:/.exec(home))?.[0];
    if (drive) roots.push(`${drive}\\Windows`, `${drive}\\Program Files`, `${drive}\\Program Files (x86)`, `${drive}\\ProgramData`);
  } else {
    // Subdirectories of /tmp and /private/tmp are roots only behind OMC_STATE_TMP_ROOTS_SENSITIVE=1.
    // The exact paths stay sensitive either way (isSensitiveStateLocation).
    if (process.env.OMC_STATE_TMP_ROOTS_SENSITIVE === '1') roots.push('/tmp', '/private/tmp');
    roots.push('/var', '/usr', '/etc', '/opt', '/private/var');
  }
  return roots;
}

function isFilesystemRoot(dir: string): boolean {
  return dirname(dir) === dir;
}

function isWithinPath(ancestor: string, candidate: string): boolean {
  const rel = relative(ancestor, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** Return true when state must not be anchored at this directory. */
export function isSensitiveStateLocation(dir: string): boolean {
  let candidate: string;
  try {
    candidate = resolve(dir);
    try { candidate = realpathSync(candidate); } catch { /* non-existent paths retain lexical validation */ }
  } catch {
    return true;
  }
  const home = (() => { try { const path = resolve(homedir()); try { return realpathSync(path); } catch { return path; } } catch { return null; } })();
  let cursor = candidate;
  for (;;) {
    const name = basename(cursor);
    const lowerName = name.toLowerCase();
    if (home && cursor === candidate && (cursor === home || (process.platform === 'win32' && cursor.toLowerCase() === home.toLowerCase()))) return true;
    if (name.startsWith('.') && name !== OmcPaths.ROOT) return true;
    if (SENSITIVE_DIR_BASENAMES.has(lowerName)) return true;
    if (isFilesystemRoot(cursor)) break;
    cursor = dirname(cursor);
  }
  if (candidate === '/tmp' || candidate === '/private/tmp') return true;
  if (isFilesystemRoot(candidate)) return true;
  return sensitiveAbsoluteRoots().some((root) => {
    const normalizedCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    let canonicalRoot = root;
    try { canonicalRoot = realpathSync(root); } catch { /* missing roots retain lexical protection */ }
    const normalizedRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
    return normalizedCandidate === normalizedRoot || isWithinPath(normalizedRoot, normalizedCandidate);
  });
}

/**
 * The OMC root of a team container worker: the leader's, which is the directory three levels above the mounted
 * team state root `<omc root>/state/team/<team>`. It is returned only for the leader's own directory
 * (OMC_TEAM_LEADER_CWD), where `omc team api` resolves the leader root. A worker's worktree gets `<worktree>/.omc`, inside the
 * mounted workspace, so its sessions, logs and notepad stay under the worktree. The container may mask `.git` and has
 * no host HOME, so this makes no git or home lookup. Null unless the container launch set OMC_TEAM_IN_CONTAINER=1.
 */
function containerTeamOmcRoot(worktreeRoot: string | undefined, env: NodeJS.ProcessEnv): string | null {
  if (env.OMC_TEAM_IN_CONTAINER !== '1') return null;
  const leaderCwd = env.OMC_TEAM_LEADER_CWD?.trim();
  if (!worktreeRoot || !leaderCwd || !isAbsolute(leaderCwd)) return null;
  if (comparablePath(worktreeRoot) !== comparablePath(leaderCwd)) {
    // A worker's own worktree lies in the mounted workspace, but the container may mask `.git`, so git cannot name
    // its root. Its `.omc` is then the root. OMC_STATE_DIR and a workspace marker still decide first.
    if (env.OMC_STATE_DIR || findWorkspaceRoot(worktreeRoot, env)) return null;
    return join(resolve(worktreeRoot), OmcPaths.ROOT);
  }
  const stateRoot = env.OMC_TEAM_STATE_ROOT?.trim();
  if (!stateRoot || !isAbsolute(stateRoot)) return null;
  const teamRoot = resolve(stateRoot);
  const stateDir = dirname(dirname(teamRoot));
  if (basename(dirname(teamRoot)) !== 'team' || basename(stateDir) !== 'state') return null;
  return dirname(stateDir);
}

function comparablePath(path: string): string {
  const resolved = resolve(path);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    // A missing path is compared lexically.
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function resolveNonGitFallbackRoot(): string {
  const home = resolve(homedir());
  if (isFilesystemRoot(home)) {
    throw new Error('Cannot resolve a safe non-git OMC state root: home resolves to the filesystem root.');
  }
  return home;
}

/**
 * Resolve the canonical state anchor for a non-git cwd.
 * Legacy cwd-local `.omc/` trees are never adopted implicitly; callers must
 * use the explicit migration surface to copy owner-matched session state.
 */
export function resolveNonGitStateAnchor(startDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const current = resolve(startDir || trustedDirectory());
    const workspaceRoot = findWorkspaceRoot(current, env);
    if (workspaceRoot && !isSensitiveStateLocation(workspaceRoot)) return workspaceRoot;
    if (isSensitiveStateLocation(current)) return resolveNonGitFallbackRoot();
    return resolveNonGitFallbackRoot();
  } catch {
    return resolveNonGitFallbackRoot();
  }
}

/**
 * Resolve the state-anchor root for an optional worktreeRoot argument.
 * Explicit git-backed directories retain the historical literal contract;
 * non-git directories use the stable non-git anchor.
 */
function resolveStateAnchorRoot(worktreeRoot?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (worktreeRoot) return resolveSuperprojectRoot(worktreeRoot) || worktreeRoot;
  return getWorktreeRoot() || resolveNonGitStateAnchor(undefined, env);
}

/**
 * Get the literal git toplevel for a directory: `git rev-parse --show-toplevel`
 * with NO submodule→superproject climb. Returns null if not in a git repository.
 *
 * SECURITY: this cached helper is not the primitive for path-restriction /
 * containment checks. Those callers must use probeGitTopLevel() so a fresh,
 * fail-closed probe guards each boundary decision. A tool operating inside a
 * submodule must be confined to that submodule working tree, not the parent
 * superproject. getWorktreeRoot() intentionally climbs for state anchoring;
 * using it for containment would widen the boundary across submodule borders
 * (see #3349 and the Codex review on PR #3350).
 */
type GitTopLevelProbe =
  | { status: 'ok'; root: string }
  | { status: 'not_a_repository' }
  | { status: 'git_missing' }
  | { status: 'probe_failed'; detail: string };

interface WorktreePathRenderScope {
  gitTopLevelProbes: Map<string, GitTopLevelProbe>;
  projectIdentifiers: Map<string, string>;
}

const worktreePathRenderScope = new AsyncLocalStorage<WorktreePathRenderScope>();
const projectIdentifierOperationScope = new AsyncLocalStorage<Map<string, string>>();

/** Run project-identity lookups in an operation-local memo scope. */
export function withProjectIdentifierScope<T>(fn: () => T): T {
  return projectIdentifierOperationScope.run(new Map(), fn);
}

/**
 * Run path lookups in an isolated render scope.
 *
 * The memo is intentionally opt-in and is discarded when the render settles.
 * Direct callers that enforce security boundaries continue to receive fresh
 * probes, while each HUD render (or one read-only aggregate state-tool call)
 * gets a new scope that observes PATH and .git metadata changes made between
 * invocations.
 */
export function withWorktreePathRenderScope<T>(fn: () => T): T {
  return worktreePathRenderScope.run(
    { gitTopLevelProbes: new Map(), projectIdentifiers: new Map() },
    fn,
  );
}

/**
 * Injectable `git rev-parse --show-toplevel` runner for tests (#3858).
 * Throw to simulate spawn/exit failures; return stdout to simulate success.
 */
export type GitShowToplevelProbe = (cwd: string) => string | Buffer;

let gitShowToplevelProbeForTests: GitShowToplevelProbe | undefined;

export function setGitShowToplevelProbeForTests(probe?: GitShowToplevelProbe): void {
  gitShowToplevelProbeForTests = probe;
  gitTopLevelCacheMap.clear();
}

function gitErrorStderr(error: unknown): string {
  if (!error || typeof error !== 'object') {
    return '';
  }
  const err = error as { stderr?: Buffer | string; message?: string };
  if (Buffer.isBuffer(err.stderr)) {
    return err.stderr.toString('utf8');
  }
  if (typeof err.stderr === 'string') {
    return err.stderr;
  }
  return typeof err.message === 'string' ? err.message : '';
}

function isGitCommandPath(path: unknown): boolean {
  if (typeof path !== 'string' || path.length === 0) {
    return false;
  }
  const base = basename(path);
  return base === 'git' || base === 'git.exe' || base === 'git.cmd' || base === 'git.bat';
}

function isConfirmedGitExecutableNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as {
    code?: string;
    path?: string;
    syscall?: string;
    status?: number | null;
    signal?: NodeJS.Signals | string | null;
    killed?: boolean;
  };
  if (err.code !== 'ENOENT') {
    return false;
  }
  if (err.killed === true) {
    return false;
  }
  if (typeof err.status === 'number') {
    return false;
  }
  if (typeof err.signal === 'string' && err.signal.length > 0) {
    return false;
  }
  const syscall = typeof err.syscall === 'string' ? err.syscall.toLowerCase() : '';
  if (!syscall.includes('spawn')) {
    return false;
  }
  return syscall.includes('git') || isGitCommandPath(err.path);
}

function isNotAGitRepositoryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as {
    status?: number;
    code?: string;
    signal?: NodeJS.Signals | string | null;
  };
  if (err.code === 'ENOENT' || err.code === 'ETIMEDOUT' || err.code === 'EACCES') {
    return false;
  }
  if (typeof err.signal === 'string' && err.signal.length > 0) {
    return false;
  }
  const stderr = gitErrorStderr(error);
  // A bare repository (the `git worktree` container layout: a bare `.git` at the
  // container root with sibling linked worktrees) answers `rev-parse
  // --show-toplevel` with exit 128 and "this operation must be run in a work
  // tree" rather than "not a git repository". That is a benign absence of a work
  // tree, not an unreadable git, so it must classify as not_a_repository instead
  // of probe_failed — otherwise every fail-closed caller (HUD statusline, state
  // resolution) throws from a legitimate container root (#3990).
  return err.status === 128 && /(?:not a git repository|must be run in a work tree)/i.test(stderr);
}

/**
 * True when `cwd` is inside a bare repository.
 *
 * A bare container legitimately carries a `.git` file (`gitdir: ./.bare`), so
 * the `.git`-present guards below cannot treat its presence as evidence of a
 * broken or foreign repository. Any failure to answer is reported as not bare,
 * which keeps those guards fail-closed by default.
 */
function isBareRepository(cwd: string): boolean {
  try {
    return (
      execFileSync('git', ['rev-parse', '--is-bare-repository'], {
        cwd,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 5000,
        env: { ...process.env, LC_ALL: 'C' },
      }).trim() === 'true'
    );
  } catch {
    return false;
  }
}

function formatGitProbeDetail(error: unknown): string {
  if (!error || typeof error !== 'object') {
    return String(error);
  }
  const err = error as {
    code?: string;
    status?: number;
    message?: string;
    signal?: NodeJS.Signals | string | null;
    killed?: boolean;
  };
  if (err.code === 'ENOENT') {
    return 'git executable not found';
  }
  if (err.code === 'EACCES') {
    return 'git executable not accessible';
  }
  if (err.code === 'ETIMEDOUT' || err.killed === true) {
    return 'git probe timed out';
  }
  if (typeof err.signal === 'string' && err.signal.length > 0) {
    return `git killed by ${err.signal}`;
  }
  const stderr = gitErrorStderr(error).trim();
  if (stderr.length > 0) {
    return stderr.split('\n')[0] ?? stderr;
  }
  if (typeof err.message === 'string' && err.message.length > 0) {
    return err.message;
  }
  if (typeof err.status === 'number') {
    return `git exited ${err.status}`;
  }
  return 'unknown git probe failure';
}

export function findGitMetadataDir(start: string): string | null {
  let current = start;
  for (;;) {
    if (existsSync(join(current, '.git'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function expandPathForCompare(path: string): string | null {
  const normalized = resolve(path);
  try {
    return realpathSync.native(normalized);
  } catch {
    try {
      return realpathSync(normalized);
    } catch {
      return null;
    }
  }
}

function canonicalizeExistingPath(path: string): string | null {
  try {
    return realpathSync(resolve(path));
  } catch {
    return null;
  }
}

/**
 * True when Git is told where the repository is through the environment, so
 * the `.git` entries on disk do not say whether `cwd` is inside a work tree.
 */
function gitRepositoryComesFromEnvironment(): boolean {
  return Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE);
}

/**
 * True when `cwd` cannot be inside a submodule: the work tree that holds it
 * has no `.git` entry above it. `git rev-parse --show-superproject-working-tree`
 * looks for the superproject from the parent of the toplevel, so it prints
 * nothing when no repository encloses that parent.
 */
function cannotHaveSuperproject(cwd: string): boolean {
  if (gitRepositoryComesFromEnvironment()) return false;
  const cwdReal = canonicalizeExistingPath(cwd);
  if (cwdReal === null) return false;
  const metadataDir = findGitMetadataDir(cwdReal);
  if (metadataDir === null) return true;
  const parent = dirname(metadataDir);
  return parent === metadataDir || findGitMetadataDir(parent) === null;
}

/** Real path of an existing path, or of a missing one resolved through its nearest existing ancestor. */
function canonicalizeWithMissingTail(path: string): string {
  const absolute = resolve(path);
  const tail: string[] = [];
  let existing = absolute;
  for (;;) {
    const real = canonicalizeExistingPath(existing);
    if (real !== null) return join(real, ...tail);
    const parent = dirname(existing);
    if (parent === existing) return normalize(absolute);
    tail.unshift(basename(existing));
    existing = parent;
  }
}

export function sameCanonicalPath(left: string, right: string): boolean {
  const a = expandPathForCompare(left);
  const b = expandPathForCompare(right);
  if (!a || !b) {
    return false;
  }
  if (a === b) {
    return true;
  }
  if (process.platform !== 'win32') {
    return false;
  }
  const fold = (value: string): string => value.replaceAll('/', '\\').toLowerCase();
  return fold(a) === fold(b);
}

function isCredibleGitWorktreeRoot(root: string): boolean {
  try {
    if (!statSync(root).isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }
  const rootReal = canonicalizeExistingPath(root);
  if (!rootReal) {
    return false;
  }
  const metadataDir = findGitMetadataDir(rootReal);
  return metadataDir !== null && sameCanonicalPath(metadataDir, rootReal);
}

function classifyGitShowToplevelStdout(stdout: string, cwd: string): GitTopLevelProbe {
  const root = stdout.trim();
  if (root.length === 0 || !isAbsolute(root) || !isCredibleGitWorktreeRoot(root)) {
    return { status: 'probe_failed', detail: 'malformed git toplevel output' };
  }
  const cwdReal = canonicalizeExistingPath(cwd);
  if (!cwdReal) {
    return { status: 'probe_failed', detail: 'malformed git toplevel output' };
  }
  const metadataDir = findGitMetadataDir(cwdReal);
  if (!metadataDir || !sameCanonicalPath(metadataDir, root)) {
    return { status: 'probe_failed', detail: 'malformed git toplevel output' };
  }
  return { status: 'ok', root: canonicalizeExistingPath(metadataDir) ?? metadataDir };
}

function classifyGitShowToplevelError(error: unknown): GitTopLevelProbe {
  if (isNotAGitRepositoryError(error)) {
    return { status: 'not_a_repository' };
  }
  if (isConfirmedGitExecutableNotFound(error)) {
    return { status: 'git_missing' };
  }
  return { status: 'probe_failed', detail: formatGitProbeDetail(error) };
}

function runGitShowToplevel(cwd: string): string {
  if (gitShowToplevelProbeForTests) {
    const result = gitShowToplevelProbeForTests(cwd);
    return Buffer.isBuffer(result) ? result.toString('utf8') : result;
  }
  return execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 5000,
    // Force English error text so isNotAGitRepositoryError's stderr match is
    // locale-independent (localized git output otherwise fails to match and
    // mis-classifies a plain "not a repository" as probe_failed, which then
    // fails closed and breaks callers such as the HUD statusline).
    env: { ...process.env, LC_ALL: 'C' },
  });
}

export function probeGitTopLevel(cwd: string): GitTopLevelProbe {
  const scope = worktreePathRenderScope.getStore();
  const scopeKey = scope ? canonicalizeExistingPath(cwd) ?? resolve(cwd) : null;
  if (scope && scopeKey) {
    const cached = scope.gitTopLevelProbes.get(scopeKey);
    if (cached) return cached;
  }

  // Outside an explicit render scope, never cache security decisions: PATH,
  // the git executable, and .git metadata can change between calls in the same
  // process. A render scope (HUD render or aggregate state read) is
  // intentionally limited to one invocation.
  let result: GitTopLevelProbe;
  try {
    result = classifyGitShowToplevelStdout(runGitShowToplevel(cwd), cwd);
  } catch (error) {
    result = classifyGitShowToplevelError(error);
  }
  if (scope && scopeKey) {
    scope.gitTopLevelProbes.set(scopeKey, result);
  }
  return result;
}

function gitMetadataFileSignature(path: string): string {
  try {
    const metadata = statSync(path);
    return [
      path,
      metadata.dev,
      metadata.ino,
      metadata.mode,
      metadata.size,
      metadata.mtimeMs,
      metadata.ctimeMs,
    ].join(':');
  } catch {
    return `${path}:missing`;
  }
}

function readGitMarker(path: string): string | null {
  let descriptor: number | undefined;
  try {
    if (!lstatSync(path).isFile()) return null;
    descriptor = openRegularFile(path);
    const buffer = Buffer.alloc(MAX_GIT_MARKER_BYTES);
    const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function commonGitDirectorySignature(linkedGitDir: string): string {
  const commondirPath = join(linkedGitDir, 'commondir');
  try {
    if (!existsSync(commondirPath)) return `${commondirPath}:absent`;

    const marker = readGitMarker(commondirPath);
    if (marker === null) return `${commondirPath}:unreadable`;
    const commonDir = canonicalizeExistingPath(resolve(linkedGitDir, marker.trim()));
    if (!commonDir || !statSync(commonDir).isDirectory()) {
      return `${commondirPath}:invalid:${marker}`;
    }

    return [
      commonDir,
      gitMetadataFileSignature(commonDir),
      gitMetadataFileSignature(join(commonDir, 'HEAD')),
      gitMetadataFileSignature(join(commonDir, 'index')),
      gitMetadataFileSignature(join(commonDir, 'config')),
    ].join(':');
  } catch {
    return `${commondirPath}:invalid`;
  }
}

interface GitMetadataSnapshot {
  directory: string;
  signature: string;
}

function getGitMetadataSnapshot(cwd: string): GitMetadataSnapshot | null {
  const metadataDir = findGitMetadataDir(canonicalizeExistingPath(cwd) ?? resolve(cwd));
  if (!metadataDir) return null;

  const canonicalDirectory = canonicalizeExistingPath(metadataDir);
  if (!canonicalDirectory) return null;

  const gitPath = join(canonicalDirectory, '.git');
  try {
    const metadata = statSync(gitPath);
    const marker = metadata.isFile() ? readGitMarker(gitPath) : '';
    if (marker === null) return null;
    let metadataPath = gitPath;
    let linkedGitDirSignature = '';
    if (metadata.isFile()) {
      const gitDirMatch = /^\s*gitdir:\s*(.+?)\s*$/im.exec(marker);
      if (!gitDirMatch?.[1]) return null;
      const linkedGitDir = resolve(canonicalDirectory, gitDirMatch[1].trim());
      const linkedGitDirReal = canonicalizeExistingPath(linkedGitDir);
      if (!linkedGitDirReal || !statSync(linkedGitDirReal).isDirectory()) return null;
      metadataPath = linkedGitDirReal;
      linkedGitDirSignature = [
        linkedGitDirReal,
        gitMetadataFileSignature(linkedGitDirReal),
        gitMetadataFileSignature(join(linkedGitDirReal, 'HEAD')),
        gitMetadataFileSignature(join(linkedGitDirReal, 'index')),
        gitMetadataFileSignature(join(linkedGitDirReal, 'config')),
        gitMetadataFileSignature(join(linkedGitDirReal, 'config.worktree')),
        gitMetadataFileSignature(join(linkedGitDirReal, 'commondir')),
        gitMetadataFileSignature(join(linkedGitDirReal, 'gitdir')),
        commonGitDirectorySignature(linkedGitDirReal),
      ].join(':');
    }

    const gitPathReal = canonicalizeExistingPath(gitPath) ?? resolve(gitPath);
    const metadataPathReal = canonicalizeExistingPath(metadataPath) ?? resolve(metadataPath);
    const signature = [
      gitPathReal,
      gitMetadataFileSignature(gitPath),
      marker,
      linkedGitDirSignature,
      metadataPathReal,
      gitMetadataFileSignature(join(metadataPathReal, 'HEAD')),
      gitMetadataFileSignature(join(metadataPathReal, 'index')),
      gitMetadataFileSignature(join(metadataPathReal, 'config')),
      gitMetadataFileSignature(join(metadataPathReal, 'config.worktree')),
    ].join(':');
    return { directory: canonicalDirectory, signature };
  } catch {
    return null;
  }
}

function getGitTopologySignature(cwd: string): string {
  const start = canonicalizeExistingPath(cwd) ?? resolve(cwd);
  const signatures: string[] = [];
  let cursor = start;
  for (;;) {
    const gitPath = join(cursor, '.git');
    if (existsSync(gitPath)) {
      let metadataPath = gitPath;
      let marker = '';
      try {
        if (statSync(gitPath).isFile()) {
          marker = readGitMarker(gitPath) ?? '<unreadable>';
          const gitDirMatch = /^\s*gitdir:\s*(.+?)\s*$/im.exec(marker);
          if (gitDirMatch?.[1]) metadataPath = resolve(cursor, gitDirMatch[1].trim());
        }
      } catch {
        // The path signature below records an unreadable or replaced marker.
      }
      const metadataReal = canonicalizeExistingPath(metadataPath) ?? resolve(metadataPath);
      signatures.push([
        cursor,
        gitMetadataFileSignature(gitPath),
        marker,
        gitMetadataFileSignature(join(metadataReal, 'HEAD')),
        gitMetadataFileSignature(join(metadataReal, 'index')),
        gitMetadataFileSignature(join(metadataReal, 'config')),
        gitMetadataFileSignature(join(metadataReal, 'config.worktree')),
        commonGitDirectorySignature(metadataReal),
      ].join(':'));
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return signatures.join('|');
}

function createStateRootCacheEntry(cwd: string, root: string | null): StateRootCacheEntry {
  return {
    root,
    metadataSignature: getGitMetadataSnapshot(cwd)?.signature ?? null,
    topologySignature: getGitTopologySignature(cwd),
    environmentSignature: gitProbeEnvironmentSignature(),
  };
}

function isStateRootCacheEntryValid(cwd: string, entry: StateRootCacheEntry): boolean {
  return (
    entry.metadataSignature === (getGitMetadataSnapshot(cwd)?.signature ?? null) &&
    entry.topologySignature === getGitTopologySignature(cwd) &&
    entry.environmentSignature === gitProbeEnvironmentSignature()
  );
}

function isGitTopLevelCacheEntryValid(
  cwd: string,
  cached: GitTopLevelCacheEntry,
): boolean {
  const current = getGitMetadataSnapshot(cwd);
  if (!current || current.signature !== cached.metadataSignature) return false;
  if (cached.topologySignature !== getGitTopologySignature(cwd)) return false;
  if (cached.environmentSignature !== gitProbeEnvironmentSignature()) return false;
  if (!sameCanonicalPath(current.directory, cached.metadataDir)) return false;
  if (!sameCanonicalPath(current.directory, cached.root)) return false;
  return isCredibleGitWorktreeRoot(cached.root);
}

function cacheGitTopLevel(key: string, root: string, cwd: string): void {
  const metadata = getGitMetadataSnapshot(cwd);
  if (!metadata || !sameCanonicalPath(metadata.directory, root)) return;

  if (gitTopLevelCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = gitTopLevelCacheMap.keys().next().value;
    if (oldest !== undefined) gitTopLevelCacheMap.delete(oldest);
  }
  gitTopLevelCacheMap.set(key, {
    root,
    metadataDir: metadata.directory,
    metadataSignature: metadata.signature,
    topologySignature: getGitTopologySignature(cwd),
    environmentSignature: gitProbeEnvironmentSignature(),
  });
}

/**
 * Resolve a literal Git top-level with positive, metadata-validated caching.
 * Security-sensitive containment decisions must call probeGitTopLevel() instead.
 */
export function getGitTopLevel(cwd?: string): string | null {
  const effectiveCwd = cwd || trustedDirectory();
  const cwdReal = canonicalizeExistingPath(effectiveCwd);
  const key = cwdReal ?? resolve(effectiveCwd);
  const cached = gitTopLevelCacheMap.get(key);
  if (cached) {
    if (isGitTopLevelCacheEntryValid(effectiveCwd, cached)) {
      gitTopLevelCacheMap.delete(key);
      gitTopLevelCacheMap.set(key, cached);
      return cached.root;
    }
    gitTopLevelCacheMap.delete(key);
  }

  // Without an enclosing `.git` entry the probe is never 'ok' (classifyGitShowToplevelStdout), even under GIT_DIR.
  // probeGitTopLevel() must still run git: its callers tell git_missing and probe_failed from not_a_repository.
  if (cwdReal !== null && findGitMetadataDir(cwdReal) === null) return null;

  const probe = probeGitTopLevel(effectiveCwd);
  if (probe.status !== 'ok') return null;
  cacheGitTopLevel(key, probe.root, effectiveCwd);
  return probe.root;
}


function formatGitProbeFailedMessage(workingDirectory: string): string {
  return (
    `workingDirectory '${workingDirectory}' git probe failed and was not used. ` +
    `Cross-repository access is not permitted; pass a path inside the current repository or start the session there.`
  );
}

/**
 * Get the state-anchor "worktree root" for a directory.
 *
 * When cwd is inside a git submodule this climbs to the outermost superproject
 * working tree so `.omc/` state anchors to the monorepo root rather than
 * polluting the submodule working tree (#3349). For normal repos and linked
 * worktrees (no superproject) it returns the literal git toplevel unchanged.
 * Returns null if not in a git repository.
 *
 * SECURITY: do NOT use this for path-restriction / containment checks — the
 * submodule climb widens the boundary across submodule borders. Use
 * probeGitTopLevel() for confinement.
 */
export function getWorktreeRoot(cwd?: string): string | null {
  const effectiveCwd = cwd || trustedDirectory();

  // Return cached value if present (LRU: move to end on access)
  if (worktreeCacheMap.has(effectiveCwd)) {
    const cached = worktreeCacheMap.get(effectiveCwd)!;
    if (
      isStateRootCacheEntryValid(effectiveCwd, cached) &&
      cached.root !== null &&
      isCredibleGitWorktreeRoot(cached.root)
    ) {
      // Refresh insertion order for LRU eviction
      worktreeCacheMap.delete(effectiveCwd);
      worktreeCacheMap.set(effectiveCwd, cached);
      return cached.root;
    }
    worktreeCacheMap.delete(effectiveCwd);
  }

  // Prefer the superproject working tree when cwd is inside a submodule (#3349);
  // otherwise the literal git toplevel.
  const root = resolveSuperprojectRoot(effectiveCwd) || getGitTopLevel(effectiveCwd);
  if (!root) {
    // Not in a git repository - do NOT cache fallback
    // so that if directory becomes a git repo later, we re-detect
    return null;
  }

  // Evict oldest entry when at capacity
  if (worktreeCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = worktreeCacheMap.keys().next().value;
    if (oldest !== undefined) {
      worktreeCacheMap.delete(oldest);
    }
  }
  worktreeCacheMap.set(effectiveCwd, createStateRootCacheEntry(effectiveCwd, root));
  return root;
}

/**
 * The directory that anchors project state for `directory`: its git worktree root, or the literal git toplevel under
 * OMC_STATE_DIR (as resolveToWorktreeRoot picks it). A directory outside git is returned unchanged. Unlike
 * resolveToWorktreeRoot it neither logs nor falls back to the trusted directory.
 */
export function resolveSessionStateAnchor(directory: string, env: NodeJS.ProcessEnv = process.env): string {
  return (env.OMC_STATE_DIR ? getGitTopLevel(directory) : getWorktreeRoot(directory)) ?? directory;
}

/**
 * Validate that a path is safe (no traversal attacks).
 *
 * @throws Error if path contains traversal sequences
 */
export function validatePath(inputPath: string): void {
  // Reject explicit path traversal
  if (inputPath.includes('..')) {
    throw new Error(`Invalid path: path traversal not allowed (${inputPath})`);
  }

  // Reject absolute paths - use isAbsolute() for cross-platform coverage
  // Covers: /unix, ~/home, C:\windows, D:/windows, \\UNC
  if (inputPath.startsWith('~') || isAbsolute(inputPath)) {
    throw new Error(`Invalid path: absolute paths not allowed (${inputPath})`);
  }
}

// ============================================================================
// OMC_STATE_DIR SUPPORT (Issue #1014)
// ============================================================================

/** Track which dual-dir warnings have been logged to avoid repeated warnings */
const dualDirWarnings = new Set<string>();

/**
 * Best-effort discovery of a centralized state location from Claude Code
 * settings.json `env` blocks. This is used only for the symmetric legacy-branch
 * warning — it never influences which root is chosen. Shell rc files are not
 * sourced by GUI-launched editors, but settings.json `env` does reach hook and
 * statusline subprocesses (verified). If discovery fails the legacy branch
 * simply stays silent for this pair, the same as before.
 */
function discoverCentralizedDirFromSettings(): string | null {
  const candidates: string[] = [];
  try {
    candidates.push(join(getClaudeConfigDir(), 'settings.json'));
  } catch { /* ignore */ }
  // Project-local settings override the user one — check both.
  // Best-effort: try cwd-adjacent .claude/settings.json even if worktreeRoot varies.
  try {
    const cw = trustedDirectory();
    candidates.push(join(cw, '.claude', 'settings.json'));
    candidates.push(join(cw, '.claude', 'settings.local.json'));
  } catch { /* ignore */ }
  for (const p of candidates) {
    try {
      const raw = readRegularFile(p);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const env = parsed?.env as Record<string, unknown> | undefined;
      const val = env?.OMC_STATE_DIR;
      if (typeof val === 'string' && val.trim()) return val.trim();
    } catch { /* malformed or missing — ignore */ }
  }
  return null;
}

/** Track which workspace anchors have already had sibling-scan warnings emitted (once per process) */
const siblingRetrofitWarned = new Set<string>();

/**
 * Scan sibling subdirs of a workspace anchor for pre-existing .omc/state/ content.
 * Deduplicated per session via a disk marker so repeated hook firings within the
 * same session don't re-stat siblings or re-emit. A fresh session (new sessionId)
 * will re-warn — intentional, since the user may not have seen the prior warning.
 *
 * Call this once per session (e.g. from session-start.mjs) rather than on every
 * getOmcRoot() invocation to keep the hot path free of readdirSync calls.
 */
export function warnSiblingRetrofit(workspaceAnchor: string, sessionId?: string): void {
  if (siblingRetrofitWarned.has(workspaceAnchor)) return;

  // Persistent per-session disk dedupe; an unvalidated sessionId must never
  // name a file, so the disk marker is skipped unless it passes SESSION_ID_REGEX.
  const sharedOmc = join(workspaceAnchor, OmcPaths.ROOT);
  if (sessionId && SESSION_ID_REGEX.test(sessionId)) {
    const markerPath = join(sharedOmc, 'state', `sibling-retrofit-warned-${sessionId}.json`);
    if (existsSync(markerPath)) {
      siblingRetrofitWarned.add(workspaceAnchor);
      return;
    }
  }

  siblingRetrofitWarned.add(workspaceAnchor);

  let entries: import('fs').Dirent<string>[];
  try {
    entries = readdirSync(workspaceAnchor, { withFileTypes: true, encoding: 'utf-8' }) as import('fs').Dirent<string>[];
  } catch {
    return;
  }

  const legacyDirs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const entryName = entry.name as string;
    const siblingStateDir = join(workspaceAnchor, entryName, OmcPaths.ROOT, 'state');
    if (existsSync(siblingStateDir)) {
      legacyDirs.push(join(workspaceAnchor, entryName, OmcPaths.ROOT));
    }
  }

  if (legacyDirs.length === 0) return;

  const dirList = legacyDirs.map(d => `  - ${d}`).join('\n');
  process.stderr.write(
    `[omc] workspace-retrofit warning: .omc-workspace anchor found at ${workspaceAnchor}\n` +
    `  but sibling repos have pre-existing local .omc/state/ content:\n${dirList}\n` +
    `  Shared state will go to: ${sharedOmc}\n` +
    `  To migrate legacy state, copy its state files by hand to ${sharedOmc}/state/\n` +
    `  (OMC_MIGRATE_LEGACY_STATE=1 does not copy them: it copies only mission-state.json within one state root)\n`
  );

  // Write disk marker so subsequent hook firings in the same session stay silent
  if (sessionId && SESSION_ID_REGEX.test(sessionId)) {
    try {
      const stateDir = join(sharedOmc, 'state');
      if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });
      const markerPath = join(stateDir, `sibling-retrofit-warned-${sessionId}.json`);
      writeFileSync(markerPath, JSON.stringify({ warnedAt: new Date().toISOString(), anchor: workspaceAnchor }));
    } catch {
      // Non-fatal — dedupe falls back to in-memory Set for this process
    }
  }
}

/**
 * Clear the sibling retrofit warning cache (useful for testing).
 * Also removes any disk markers under the given omcStateDir when provided.
 * @internal
 */
export function clearSiblingRetrofitWarnings(omcStateDir?: string): void {
  siblingRetrofitWarned.clear();
  if (omcStateDir) {
    try {
      const stateDir = join(omcStateDir, 'state');
      if (!existsSync(stateDir)) return;
      const entries = readdirSync(stateDir, { withFileTypes: true, encoding: 'utf-8' }) as import('fs').Dirent<string>[];
      for (const entry of entries) {
        const name = entry.name as string;
        if (name.startsWith('sibling-retrofit-warned-') && name.endsWith('.json')) {
          try { unlinkSync(join(stateDir, name)); } catch { /* non-fatal */ }
        }
      }
    } catch {
      // Non-fatal
    }
  }
}

/**
 * Clear the dual-directory warning cache (useful for testing).
 * @internal
 */
export function clearDualDirWarnings(): void {
  dualDirWarnings.clear();
}

/**
 * The git common directory of a checkout as an absolute path, or null when git cannot say. The first call asks for
 * --path-format=absolute. Git before 2.31 does not know that flag: it echoes it and prints the path relative to the checkout.
 * A reply that echoes the flag or has more than one line, and a failed call, are asked again without the flag and resolved
 * against the checkout.
 */
function gitCommonDirOf(checkout: string): string | null {
  const run = (args: string[]): string | null => {
    try {
      return execFileSync('git', args, {
        cwd: checkout,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 5000,
      }).trim();
    } catch {
      return null;
    }
  };
  const absolute = run(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (absolute && !absolute.includes('--path-format') && !absolute.includes('\n')) return absolute;
  const plain = run(['rev-parse', '--git-common-dir']);
  if (!plain || plain.includes('\n')) return null;
  return resolve(checkout, plain);
}

/**
 * Get a stable project identifier for centralized state storage.
 *
 * Uses a hybrid strategy:
 * 1. Git remote URL hash (stable across worktrees and clones of the same repo)
 * 2. Fallback to worktree root path hash (for local-only repos without remotes)
 *
 * Format: `{dirName}-{hash}` where hash is first 16 chars of SHA-256.
 * Example: `my-project-a1b2c3d4e5f6g7h8`
 *
 * @param worktreeRoot - Optional worktree root path
 * @param env - The environment OMC_DISABLE_MULTIREPO is read from (default: the process environment)
 * @returns A stable project identifier string
 */
export function getProjectIdentifier(worktreeRoot?: string, env: NodeJS.ProcessEnv = process.env): string {
  // NOTE: intentionally does NOT apply the submodule→superproject climb. The
  // project identifier is a state *identity* (used for OMC_STATE_DIR centralized
  // dirs, which never live inside the working tree), and a submodule must keep
  // its OWN identity — see the "should not change identifier for submodules"
  // test. The #3349 climb applies only to the on-disk `.omc/` *location*
  // (getOmcRoot's default branch), not to identity. The no-arg fallback uses
  // getGitTopLevel() (literal toplevel, no climb) so a process launched inside a
  // submodule still resolves the submodule's own identity, and findWorkspaceRoot
  // below sees the unclimbed root so an inner `.omc-workspace` marker is honored.
  const root = worktreeRoot || getGitTopLevel() || trustedDirectory();
  const operationScope = projectIdentifierOperationScope.getStore();
  const operationScopeKey = operationScope ? canonicalizeExistingPath(root) ?? resolve(root) : null;
  if (operationScope && operationScopeKey) {
    const cached = operationScope.get(operationScopeKey);
    if (cached !== undefined) return cached;
  }
  const scope = worktreePathRenderScope.getStore();
  const scopeKey = scope ? canonicalizeExistingPath(root) ?? resolve(root) : null;
  if (scope && scopeKey) {
    const cached = scope.projectIdentifiers.get(scopeKey);
    if (cached !== undefined) return cached;
  }

  // Workspace marker can supply a stable, user-controlled identifier.
  // This wins over git remote so multi-repo workspaces have one consistent ID.
  const workspaceRoot = findWorkspaceRoot(root, env);
  if (workspaceRoot) {
    const cfg = readWorkspaceMarkerConfig(workspaceRoot);
    if (cfg.id && typeof cfg.id === 'string' && cfg.id.trim()) {
      const safeId = cfg.id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      const hash = createHash('sha256').update(safeId).digest('hex').slice(0, 16);
      const identifier = `${safeId}-${hash}`;
      if (operationScope && operationScopeKey) operationScope.set(operationScopeKey, identifier);
      if (scope && scopeKey) scope.projectIdentifiers.set(scopeKey, identifier);
      return identifier;
    }
    // No explicit id — derive a stable identifier from the workspace path so
    // sibling subrepos inside the same workspace share one ID.
    const hash = createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 16);
    const dirName = basename(workspaceRoot).replace(/[^a-zA-Z0-9_-]/g, '_');
    const identifier = `${dirName}-${hash}`;
    if (operationScope && operationScopeKey) operationScope.set(operationScopeKey, identifier);
    if (scope && scopeKey) scope.projectIdentifiers.set(scopeKey, identifier);
    return identifier;
  }

  let remoteUrl = '';
  try {
    remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim();
  } catch {
    // No git remote (local-only repo or not a git repo) — use the normalized
    // repository identity below.
  }

  // For linked worktrees (created via `git worktree add`), resolve to the
  // primary repository root so all worktrees of the same repo produce the
  // same project identifier. Without this, sibling worktrees like
  // `repo.feature-x/` and `repo.feature-y/` would create separate state
  // directories despite sharing the same remote URL hash.
  // Not a git repo or git failed: the common directory is null and the worktree root stands.
  let primaryRoot = root;
  let commonDir: string | null = null;
  const gitDir = gitCommonDirOf(root);
  if (gitDir) {
    try {
      // The identifier hashes this path: realpath, with forward slashes as git prints them on Windows (same as provider-task-log.cjs).
      commonDir = realpathSync(gitDir).replace(/\\/g, '/');
    } catch {
      commonDir = null;
    }
  }
  if (commonDir) {
    // Only resolve when --git-common-dir points to a .git directory.
    // - Linked worktrees: returns <primary>/.git → dirname gives primary root ✓
    // - Submodules: returns <super>/.git/modules/<name> → skip (wrong parent)
    // - Bare repos: returns the repo root itself (no .git suffix) → skip
    //   (dirname would go up to the parent folder, colliding sibling repos)
    const isGitDir = basename(commonDir) === '.git';
    const isSubmodule = commonDir.includes('/.git/modules/');
    if (isGitDir && !isSubmodule) {
      const resolved = dirname(commonDir);
      if (resolved && resolved !== root) {
        primaryRoot = resolved;
      }
    }
  }

  const source = remoteUrl || primaryRoot;
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const dirName = basename(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, '_');
  const identifier = `${dirName}-${hash}`;
  if (operationScope && operationScopeKey) operationScope.set(operationScopeKey, identifier);
  if (scope && scopeKey) scope.projectIdentifiers.set(scopeKey, identifier);
  return identifier;
}

/**
 * Get the .omc root directory path.
 *
 * When OMC_STATE_DIR is set, returns $OMC_STATE_DIR/{project-identifier}/
 * instead of {worktree}/.omc/. This allows centralized state storage that
 * survives worktree deletion.
 *
 * @param worktreeRoot - Optional worktree root
 * @param env - The environment OMC_STATE_DIR and OMC_DISABLE_MULTIREPO are read from (default: the process environment)
 * @param warn - Receives the notice that the legacy and the centralized state directory both exist (default: console.warn).
 *   The Jev commands pass a sink that checks the notice against the API key before it is printed.
 * @returns Absolute path to the omc root directory
 */
export function getOmcRoot(
  worktreeRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn,
): string {
  const containerRoot = containerTeamOmcRoot(worktreeRoot, env);
  if (containerRoot) return containerRoot;
  const customDir = env.OMC_STATE_DIR;
  if (customDir) {
    // Centralized state lives at $OMC_STATE_DIR/{projectId} — outside the
    // working tree — so the #3349 stray-`.omc`-in-submodule problem does not
    // apply here. Identity must NOT climb: use the literal git toplevel
    // (getGitTopLevel) for the no-arg fallback so a submodule launched without
    // an explicit worktreeRoot keeps its own centralized id rather than merging
    // into the parent project's (preserves submodule identity).
    const root = worktreeRoot || getGitTopLevel() || trustedDirectory();
    const workspaceRoot = findWorkspaceRoot(root, env);
    const gitTopLevel = getGitTopLevel(root);
    const projectId = !gitTopLevel && !workspaceRoot ? 'non-git' : getProjectIdentifier(root, env);
    const centralizedPath = join(customDir, projectId);

    // Log notice if both legacy .omc/ and new centralized dir exist
    const legacyPath = join(root, OmcPaths.ROOT);
    const warningKey = `${legacyPath}:${centralizedPath}`;
    if (!dualDirWarnings.has(warningKey) && existsSync(legacyPath) && existsSync(centralizedPath)) {
      dualDirWarnings.add(warningKey);
      warn(
        `[omc] Both legacy state dir (${legacyPath}) and centralized state dir (${centralizedPath}) exist. ` +
        `Using centralized dir. Consider migrating data from the legacy dir and removing it.`
      );
    }

    return centralizedPath;
  }

  // Workspace marker overrides git root resolution. This enables multi-repo
  // workspaces where the parent dir is not itself a git repo: all sub-repos
  // share the same .omc/ at the marker location.
  const workspaceAnchor = findWorkspaceRoot(worktreeRoot, env);
  if (workspaceAnchor && !isSensitiveStateLocation(workspaceAnchor)) {
    // Symmetric diagnostic: the legacy branch was previously silent.
    // If a centralized sibling already exists (best-effort discovery via
    // settings.json `env`), warn so the misconfigured half is visible.
    try {
      const legacyPathW = join(workspaceAnchor, OmcPaths.ROOT);
      const discoveredCentral = discoverCentralizedDirFromSettings();
      if (discoveredCentral) {
        const wsCfg = readWorkspaceMarkerConfig(workspaceAnchor);
        let projectIdW: string;
        if (wsCfg.id && typeof wsCfg.id === 'string' && wsCfg.id.trim()) {
          const safeId = wsCfg.id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
          projectIdW = `${safeId}-${createHash('sha256').update(safeId).digest('hex').slice(0, 16)}`;
        } else {
          projectIdW = `${basename(workspaceAnchor).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(workspaceAnchor).digest('hex').slice(0, 16)}`;
        }
        const centralizedPathW = join(discoveredCentral, projectIdW);
        const warningKeyW = `${legacyPathW}:${centralizedPathW}`;
        if (!dualDirWarnings.has(warningKeyW) && existsSync(legacyPathW) && existsSync(centralizedPathW)) {
          dualDirWarnings.add(warningKeyW);
          warn(
            `[omc] Both legacy state dir (${legacyPathW}) and centralized state dir (${centralizedPathW}) exist. ` +
              `Using legacy dir (OMC_STATE_DIR not set in this process). Set OMC_STATE_DIR via settings.json env to use centralized dir consistently.`
          );
        }
      }
    } catch { /* best-effort diagnostic only — never break resolution */ }
    return join(workspaceAnchor, OmcPaths.ROOT);
  }

  const root = resolveStateAnchorRoot(worktreeRoot, env);
  if (!getGitTopLevel(root)) {
    return join(resolveNonGitStateAnchor(root, env), OmcPaths.ROOT);
  }
  // Symmetric diagnostic for git-anchored projects: the legacy branch was
  // previously silent. If a centralized sibling already exists (discoverable
  // via settings.json `env`), warn so the misconfigured half is visible.
  try {
    const legacyPath = join(root, OmcPaths.ROOT);
    const discoveredCentral = discoverCentralizedDirFromSettings();
    if (discoveredCentral) {
      const projectId = getProjectIdentifier(root, env);
      const centralizedPath = join(discoveredCentral, projectId);
      const warningKey = `${legacyPath}:${centralizedPath}`;
      if (!dualDirWarnings.has(warningKey) && existsSync(legacyPath) && existsSync(centralizedPath)) {
        dualDirWarnings.add(warningKey);
        warn(
          `[omc] Both legacy state dir (${legacyPath}) and centralized state dir (${centralizedPath}) exist. ` +
            `Using legacy dir (OMC_STATE_DIR not set in this process). Set OMC_STATE_DIR via settings.json env to use centralized dir consistently.`
        );
      }
    }
  } catch { /* best-effort diagnostic only */ }
  return join(root, OmcPaths.ROOT);
}

/**
 * The .omc root of a project for the files a tool writes: getOmcRoot inside a git repository or a workspace root. Outside
 * them it is <project>/.omc, or with OMC_STATE_DIR set a folder for this directory under OMC_STATE_DIR, so a write never
 * recreates a deleted project. getOmcRoot outside git is ~/.omc, which every such project would share, so it is not used there.
 */
export function projectOmcRoot(project: string, env: NodeJS.ProcessEnv = process.env): string {
  const marker = findWorkspaceRoot(project, env);
  // A marker in a sensitive place (the temp directory, home) anchors nothing, as in getOmcRoot.
  const workspaceRoot = marker !== null && !isSensitiveStateLocation(marker) ? marker : null;
  const gitRoot = getGitTopLevel(project);
  if (workspaceRoot === null && gitRoot === null) {
    return env.OMC_STATE_DIR ? join(env.OMC_STATE_DIR, getProjectIdentifier(project, env)) : join(project, '.omc');
  }
  // getOmcRoot is called with the top level, so a subdirectory of a repository uses the repository's .omc.
  return getOmcRoot(workspaceRoot ?? gitRoot ?? project, env);
}

/**
 * Project-local `.omc` directory of `dir`, exactly `<dir>/.omc`.
 *
 * For data that belongs to the project directory itself, such as cron scripts
 * and the debug adapter file the user writes into the project. Unlike getOmcRoot(), it never
 * follows OMC_STATE_DIR, never climbs to a git toplevel or workspace marker, and never falls back
 * to the home directory for a non-git project.
 */
export function getProjectOmcDir(dir: string): string {
  return join(dir, OmcPaths.ROOT);
}

/**
 * Resolve a relative path under .omc/ to an absolute path.
 * Validates the path is within the omc boundary.
 *
 * @param relativePath - Path relative to .omc/ (e.g., "state/ralph.json")
 * @param worktreeRoot - Optional worktree root (auto-detected if not provided)
 * @returns Absolute path
 * @throws Error if path would escape omc boundary
 */
export function resolveOmcPath(relativePath: string, worktreeRoot?: string): string {
  validatePath(relativePath);

  const omcDir = getOmcRoot(worktreeRoot);
  const fullPath = normalize(resolve(omcDir, relativePath));

  // Verify resolved path is still under omc directory
  const relativeToOmc = relative(omcDir, fullPath);
  if (relativeToOmc.startsWith('..') || relativeToOmc.startsWith(sep + '..')) {
    throw new Error(`Path escapes omc boundary: ${relativePath}`);
  }

  return fullPath;
}

/**
 * Resolve a state file path.
 *
 * State files follow the naming convention: {mode}-state.json
 * Examples: ralph-state.json, ultrawork-state.json, autopilot-state.json
 *
 * @deprecated Use resolveSessionStatePaths instead.
 * @param stateName - State name (e.g., "ralph", "ultrawork", or "ralph-state")
 * @param worktreeRoot - Optional worktree root
 * @returns Absolute path to state file
 */
export function resolveStatePath(stateName: string, worktreeRoot?: string): string {
  // Normalize: ensure -state suffix is present, then add .json
  const normalizedName = stateName.endsWith('-state') ? stateName : `${stateName}-state`;
  return resolveOmcPath(`state/${normalizedName}.json`, worktreeRoot);
}

/**
 * Ensure a directory exists under .omc/.
 * Creates parent directories as needed.
 *
 * @param relativePath - Path relative to .omc/
 * @param worktreeRoot - Optional worktree root
 * @returns Absolute path to the created directory
 */
export function ensureOmcDir(relativePath: string, worktreeRoot?: string): string {
  const fullPath = resolveOmcPath(relativePath, worktreeRoot);

  if (!existsSync(fullPath)) {
    try {
      mkdirSync(fullPath, { recursive: true });
    } catch (err) {
      // On Windows, concurrent hooks can race past the existsSync check and
      // throw EEXIST. Safe to ignore — see atomic-write.ts:ensureDirSync.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }

  return fullPath;
}

/**
 * Get the absolute path to the project memory file.
 *
 * A directory outside git with no workspace marker has no repository to key
 * on. Its memory goes to a per-directory file, so directories that share the
 * non-git state anchor do not read each other's notes.
 */
export function getWorktreeProjectMemoryPath(worktreeRoot?: string): string {
  if (memorySwitch('memory', process.env)) return join(memoryStateRoot(worktreeRoot ?? trustedDirectory()), 'project-memory.json');
  if (worktreeRoot && !getGitTopLevel(worktreeRoot) && !findWorkspaceRoot(worktreeRoot)) return folderProjectMemoryPath(worktreeRoot);
  return join(getOmcRoot(worktreeRoot), 'project-memory.json');
}

/**
 * The per-folder project memory file of a folder outside git with no workspace marker: `project-memory/<name>-<hash>.json` under
 * its omc root. It is the path getWorktreeProjectMemoryPath gave such a folder before OMC_MEMORY=1 (see legacyProjectMemoryPath
 * in src/lib/memory-location.ts).
 */
export function folderProjectMemoryPath(folder: string): string {
  const realRoot = canonicalizeExistingPath(folder) ?? resolve(folder);
  const hash = createHash('sha256').update(realRoot).digest('hex').slice(0, 16);
  const name = basename(realRoot).replace(/[^a-zA-Z0-9_-]/g, '_') || 'root';
  return join(getOmcRoot(folder), 'project-memory', `${name}-${hash}.json`);
}

/**
 * Clear the worktree cache (useful for testing).
 */
export function clearWorktreeCache(): void {
  worktreeCacheMap.clear();
  gitTopLevelCacheMap.clear();
  superprojectCacheMap.clear();
  workspaceCacheMap.clear();
}

// ============================================================================
// SESSION-SCOPED STATE PATHS
// ============================================================================

/** Regex for valid session IDs: alphanumeric, hyphens, underscores, max 256 chars */
const SESSION_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

// ============================================================================
// AUTOMATIC PROCESS SESSION ID (Issue #456)
// ============================================================================

/**
 * Auto-generated session ID for the current process.
 * Uses PID + process start timestamp to be unique even if PIDs are reused.
 * Generated once at module load time and stable for the process lifetime.
 */
let processSessionId: string | null = null;

/**
 * Get or generate a unique session ID for the current process.
 *
 * Format: `pid-{PID}-{startTimestamp}`
 * Example: `pid-12345-1707350400000`
 *
 * This prevents concurrent Claude Code instances in the same repo from
 * sharing state files (Issue #456). The ID is stable for the process
 * lifetime and unique across concurrent processes.
 *
 * @returns A unique session ID for the current process
 */
export function getProcessSessionId(): string {
  if (!processSessionId) {
    // process.pid is unique among concurrent processes.
    // Adding a timestamp handles PID reuse after process exit.
    const pid = process.pid;
    const startTime = Date.now();
    processSessionId = `pid-${pid}-${startTime}`;
  }
  return processSessionId;
}

/**
 * Reset the process session ID (for testing only).
 * @internal
 */
export function resetProcessSessionId(): void {
  processSessionId = null;
}

/**
 * Validate a session ID to prevent path traversal attacks.
 *
 * @param sessionId - The session ID to validate
 * @throws Error if session ID is invalid
 */
export function validateSessionId(sessionId: string): void {
  if (!sessionId) {
    throw new Error('Session ID cannot be empty');
  }
  if (sessionId.includes('..') || sessionId.includes('/') || sessionId.includes('\\')) {
    throw new Error(`Invalid session ID: path traversal not allowed (${sessionId})`);
  }
  if (!SESSION_ID_REGEX.test(sessionId)) {
    throw new Error(`Invalid session ID: must be alphanumeric with hyphens/underscores, max 256 chars (${sessionId})`);
  }
}

/**
 * Validate a transcript path to prevent arbitrary file reads.
 * Transcript files should only be read from known Claude directories.
 *
 * @param transcriptPath - The transcript path to validate
 * @returns true if path is valid, false otherwise
 */
export function isValidTranscriptPath(transcriptPath: string): boolean {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return false;
  }

  // Reject path traversal
  if (transcriptPath.includes('..')) {
    return false;
  }

  // Only "~" and "~/" name the home directory; "~name" is a relative path.
  const homeRelative = transcriptPath === '~' || transcriptPath.startsWith('~/') || transcriptPath.startsWith('~\\');

  // Must be absolute
  if (!isAbsolute(transcriptPath) && !homeRelative) {
    return false;
  }

  // Expand home directory if present
  let expandedPath = transcriptPath;
  if (homeRelative) {
    expandedPath = join(homedir(), transcriptPath.slice(1));
  }

  // Compare real paths, so a symlink under an allowed prefix cannot point outside it.
  // A missing file is resolved through its nearest existing ancestor, so it is compared
  // in the same form as the prefixes (e.g. /tmp and /private/tmp on macOS).
  const real = (path: string): string => canonicalizeWithMissingTail(path);
  const normalized = real(expandedPath);
  const home = homedir();

  // Allowed: [$CLAUDE_CONFIG_DIR|~/.claude], its projects directory by real path (which may link to another disk),
  // ~/.omc/..., system temp dir
  const allowedPrefixes = [
    getClaudeConfigDir(),
    join(getClaudeConfigDir(), 'projects'),
    join(home, '.omc'),
    tmpdir(), // honors $TMPDIR; covers /tmp and macOS /var/folders defaults
    '/tmp',
    '/var/folders', // macOS temp
  ].map(real);

  return allowedPrefixes.some((prefix) => {
    const rel = relative(prefix, normalized);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
}


/**
 * Resolve a session-scoped state file path.
 * Path: {omcRoot}/state/sessions/{sessionId}/{mode}-state.json
 *
 * @deprecated Use resolveSessionStatePaths instead.
 * @param stateName - State name (e.g., "ralph", "ultrawork")
 * @param sessionId - Session identifier
 * @param worktreeRoot - Optional worktree root
 * @returns Absolute path to session-scoped state file
 */
export function resolveSessionStatePath(stateName: string, sessionId: string, worktreeRoot?: string): string {
  validateSessionId(sessionId);

  const normalizedName = stateName.endsWith('-state') ? stateName : `${stateName}-state`;
  return resolveOmcPath(`state/sessions/${sessionId}/${normalizedName}.json`, worktreeRoot);
}

// ============================================================================
// SessionStatePaths — branded struct return (multi-repo Wave A)
// ============================================================================

/**
 * Branded path types prevent silently passing a read-only fallback path to a
 * writer (or vice versa) across 19+ call sites. The brand is intentionally
 * structural-only (no runtime cost) — TS-level discrimination.
 *
 * Producer of the brand: `resolveSessionStatePaths()` exclusively.
 * Consumers (writeModeState / readModeState etc.) accept only the branded
 * variant for their direction, so a hook that grabs `effectiveRead` when it
 * meant `effectiveWrite` becomes a compile-time error.
 */
export type ReadPath = string & { readonly __brand: 'ReadPath' };
export type WritePath = string & { readonly __brand: 'WritePath' };

/**
 * Resolved paths for a session-scoped state file. Use `effectiveRead` for
 * reads (probes session-scoped first, then legacy fallback) and
 * `effectiveWrite` for writes (always session-scoped when sessionId is
 * provided; legacy root only when sessionId is absent — back-compat mode).
 *
 * Fields:
 *  - `sessionScoped`: `.omc/state/sessions/{sessionId}/{name}.json` (or empty when no sid).
 *  - `legacy`: `.omc/state/{name}.json` — preserved for backwards-compat reads.
 *  - `effectiveRead`: brand-typed path the caller should READ from.
 *    When sid is set and the session-scoped file exists, this is sessionScoped;
 *    otherwise legacy.
 *  - `effectiveWrite`: brand-typed path the caller should WRITE to.
 *    When sid is set, always sessionScoped. When sid is absent, legacy.
 */
export interface SessionStatePaths {
  sessionScoped: string;
  legacy: string;
  effectiveRead: ReadPath;
  effectiveWrite: WritePath;
}

/**
 * Options for resolveSessionStatePaths.
 *
 * `migrate`: opt-in one-shot legacy→session copy. Default: false (read-legacy-as-
 * fallback, write session-only). When migrate=true OR `OMC_MIGRATE_LEGACY_STATE=1`
 * is set, callers that wrap their write through a migration helper will copy the
 * legacy file using a `.migrating` sentinel + atomic rename for crash recovery.
 */
export interface ResolveSessionStatePathsOptions {
  migrate?: boolean;
  /** Exact JSON filename for transient state files outside the `*-state.json` naming scheme. */
  fileName?: string;
  /**
   * An explicit OMC root: one the caller already resolved, or the root of cwd-independent session state such as the session
   * guard. The path layout is unchanged; only the root lookup is skipped, so a caller that resolved the root for other state
   * does not resolve it twice (and stays inside its own time budget).
   */
  omcRoot?: string;
  /** Hash a session ID that fails validation instead of throwing (the session guard accepts arbitrary session IDs). */
  hashInvalidSessionId?: boolean;
}

/**
 * Canonical session-scoped state path resolver. Returns a branded struct so
 * callers cannot accidentally write to the read-fallback path. See
 * `SessionStatePaths` for field semantics.
 *
 * When `sessionId` is undefined or empty, the function operates in legacy
 * mode: `sessionScoped` is the empty string, both `effectiveRead` and
 * `effectiveWrite` brand the legacy path. This preserves single-plan/single-
 * session repos unchanged.
 *
 * @internal Internal-ish helpers (resolveStatePath, resolveSessionStatePath
 * single-string variant) remain for back-compat but new code should prefer
 * this helper.
 */
export function resolveSessionStatePaths(
  stateName: string,
  sessionId?: string,
  worktreeRoot?: string,
  opts?: ResolveSessionStatePathsOptions,
): SessionStatePaths {
  const normalizedName = stateName.endsWith('-state') ? stateName : `${stateName}-state`;
  const fileName = opts?.fileName ?? `${normalizedName}.json`;
  if (
    (opts?.fileName !== undefined || opts?.omcRoot !== undefined)
    && (fileName.trim() !== fileName || !/^[A-Za-z0-9][A-Za-z0-9_-]*\.json$/.test(fileName))
  ) {
    throw new Error(`Invalid session state filename: ${fileName}`);
  }
  if (opts?.omcRoot !== undefined && opts.omcRoot.trim() === '') {
    throw new Error('Invalid omcRoot: must be a non-empty path');
  }
  const anchor = opts?.omcRoot === undefined && worktreeRoot ? resolveSessionStateAnchor(worktreeRoot) : undefined;
  const resolveFor = (relativePath: string): string => {
    if (opts?.omcRoot === undefined) return resolveOmcPath(relativePath, anchor);
    const root = resolve(opts.omcRoot);
    const fullPath = resolve(root, relativePath);
    const rel = relative(root, fullPath);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Path escapes omc boundary: ${relativePath}`);
    return fullPath;
  };
  const legacy = resolveFor(`state/${fileName}`);
  if (!sessionId) {
    return {
      sessionScoped: '',
      legacy,
      effectiveRead: legacy as ReadPath,
      effectiveWrite: legacy as WritePath,
    };
  }
  let resolvedSessionId = sessionId;
  if (opts?.hashInvalidSessionId) {
    try {
      validateSessionId(resolvedSessionId);
    } catch {
      resolvedSessionId = createHash('sha256').update(String(resolvedSessionId)).digest('hex');
    }
  } else {
    validateSessionId(resolvedSessionId);
  }
  const sessionScoped = resolveFor(`state/sessions/${resolvedSessionId}/${fileName}`);
  // effectiveRead probes session-scoped first; fall back to legacy when the
  // session-scoped file does not yet exist (first-read back-compat).
  const effectiveRead = (existsSync(sessionScoped) ? sessionScoped : legacy) as ReadPath;
  return {
    sessionScoped,
    legacy,
    effectiveRead,
    effectiveWrite: sessionScoped as WritePath,
  };
}

/**
 * Whether opt-in legacy→session migration is enabled for this process.
 * Checked by writers that wrap migration around their write step.
 */
export function isLegacyStateMigrationEnabled(): boolean {
  return process.env.OMC_MIGRATE_LEGACY_STATE === '1';
}

/**
 * Get the session state directory path.
 * Path: {omcRoot}/state/sessions/{sessionId}/
 *
 * @param sessionId - Session identifier
 * @param worktreeRoot - Optional worktree root
 * @returns Absolute path to session state directory
 */
export function getSessionStateDir(sessionId: string, worktreeRoot?: string): string {
  validateSessionId(sessionId);
  const anchor = worktreeRoot ? resolveSessionStateAnchor(worktreeRoot) : undefined;
  return join(getOmcRoot(anchor), 'state', 'sessions', sessionId);
}

/**
 * List all session IDs that have state directories.
 *
 * @param worktreeRoot - Optional worktree root
 * @returns Array of session IDs
 */
export function listSessionIds(worktreeRoot?: string): string[] {
  const anchor = worktreeRoot ? resolveSessionStateAnchor(worktreeRoot) : undefined;
  const sessionsDir = join(getOmcRoot(anchor), 'state', 'sessions');

  if (!existsSync(sessionsDir)) {
    return [];
  }

  try {
    const entries = readdirSync(sessionsDir, { withFileTypes: true });
    return entries
      .filter(entry => entry.isDirectory() && SESSION_ID_REGEX.test(entry.name))
      .map(entry => entry.name);
  } catch {
    return [];
  }
}

/**
 * Ensure the session state directory exists.
 *
 * @param sessionId - Session identifier
 * @param worktreeRoot - Optional worktree root
 * @returns Absolute path to the session state directory
 */
export function ensureSessionStateDir(sessionId: string, worktreeRoot?: string): string {
  const sessionDir = getSessionStateDir(sessionId, worktreeRoot);

  if (!existsSync(sessionDir)) {
    try {
      mkdirSync(sessionDir, { recursive: true });
    } catch (err) {
      // On Windows, concurrent hooks can race past the existsSync check and
      // throw EEXIST. Safe to ignore — see atomic-write.ts:ensureDirSync.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }

  return sessionDir;
}

/**
 * Resolve a directory path to its git worktree root.
 *
 * Walks up from `directory` using `git rev-parse --show-toplevel`.
 * Falls back to the trusted directory of the call (`trustedDirectory()`, which is process.cwd() when no caller
 * set one): its worktree root, then the directory itself.
 *
 * This ensures .omc/ state is always written at the worktree root,
 * even when called from a subdirectory (fixes #576).
 *
 * @param directory - Any directory inside a git worktree (optional)
 * @returns The worktree root (never a subdirectory)
 */
export function resolveToWorktreeRoot(directory?: string): string {
  // The resolved root feeds BOTH on-disk `.omc/` placement AND, under
  // OMC_STATE_DIR, the centralized-state *identity* (getProjectIdentifier).
  // The #3349 submodule→superproject climb exists ONLY to place `.omc/` at the
  // superproject working tree; it must NOT change a submodule's centralized
  // identity (that contract is documented on getProjectIdentifier/getOmcRoot).
  // So when OMC_STATE_DIR is set — where on-disk placement is moot and identity
  // is all that matters — resolve to the literal git toplevel (no climb) so a
  // hook/session launched inside a submodule keeps its own id instead of
  // merging into the parent superproject's. Non-submodule repos and linked
  // worktrees are unaffected: with no superproject the two resolvers are equal.
  // See PR #3350 Codex review (hook normalization / submodule identity).
  const resolveRoot = process.env.OMC_STATE_DIR ? getGitTopLevel : getWorktreeRoot;
  if (directory) {
    const resolved = resolve(directory);
    const root = resolveRoot(resolved);
    if (root) return root;

    console.error('[worktree] non-git directory provided, falling back to process root', {
      directory: resolved,
    });
  }
  // Fallback: the trusted directory of this call (the MCP server / CLI entry point when no caller set one)
  const trusted = trustedDirectory();
  return resolveRoot(trusted) || trusted;
}

// ============================================================================
// TRANSCRIPT PATH RESOLUTION (Issue #1094)
// ============================================================================

/**
 * Resolve a Claude Code transcript path that may be mismatched in worktree sessions.
 *
 * When Claude Code runs inside a worktree (.claude/worktrees/X), it encodes the
 * worktree CWD into the project directory path, creating a transcript_path like:
 *   ~/.claude/projects/-path-to-project--claude-worktrees-X/<session>.jsonl
 *
 * But the actual transcript lives at the original project's path:
 *   ~/.claude/projects/-path-to-project/<session>.jsonl
 *
 * Claude Code encodes `/` and `.` as `-`. The `.claude/worktrees/`
 * segment becomes `-claude-worktrees-`, preceded by a `-` from the path
 * separator, yielding the distinctive `--claude-worktrees-` pattern in the
 * encoded directory name.
 *
 * This function detects the mismatch and resolves to the correct path.
 *
 * @param transcriptPath - The transcript_path from Claude Code hook input
 * @param cwd - Optional CWD for fallback detection
 * @returns The resolved transcript path (original if already correct or no resolution found)
 */
export function resolveTranscriptPath(transcriptPath: string | undefined, cwd?: string): string | undefined {
  if (!transcriptPath) return undefined;

  // Fast path: if the file already exists, no resolution needed
  if (existsSync(transcriptPath)) return transcriptPath;

  // Strategy 1: Detect worktree-encoded segment in the transcript path itself.
  // The pattern `--claude-worktrees-` appears when Claude Code encodes a CWD
  // containing `/.claude/worktrees/` (separator `/` → `-`, dot `.` → `-`).
  // Strip everything from this pattern to the next `/` to recover the original
  // project directory encoding.
  const worktreeSegmentPattern = /--claude-worktrees-[^/\\]+/;
  if (worktreeSegmentPattern.test(transcriptPath)) {
    const resolved = transcriptPath.replace(worktreeSegmentPattern, '');
    if (existsSync(resolved)) return resolved;
  }

  // Strategy 2: Use CWD to detect worktree and reconstruct the path.
  // When the CWD contains `<sep>.claude<sep>worktrees<sep>`, we can derive the
  // main project root and look for the transcript there. The marker is
  // normalized so it matches the OS-native separator — on Windows the CWD uses
  // `\`, so a hard-coded `/.claude/worktrees/` would never match.
  const effectiveCwd = cwd || process.cwd();
  const normalizedCwd = normalize(effectiveCwd);
  const worktreeMarker = normalize('/.claude/worktrees/');
  const markerIdx = normalizedCwd.indexOf(worktreeMarker);
  if (markerIdx !== -1) {
    // The marker includes its leading separator, so everything before it is
    // the main project root.
    const mainProjectRoot = normalizedCwd.substring(0, markerIdx);

    // Extract the session filename. basename handles both separators on
    // Windows (transcript_path arrives with `\`) and `/` on POSIX.
    const sessionFile = basename(transcriptPath);
    if (sessionFile) {
      // The projects directory is under the Claude config dir
      const projectsDir = join(getClaudeConfigDir(), 'projects');

      if (existsSync(projectsDir)) {
        // Encode the main project root the same way Claude Code does.
        const encodedMain = encodeProjectPath(mainProjectRoot);
        const resolvedPath = join(projectsDir, encodedMain, sessionFile);
        if (existsSync(resolvedPath)) return resolvedPath;
      }
    }
  }

  // Strategy 3: Detect native git worktree via git-common-dir.
  // When CWD is a linked worktree (created by `git worktree add`), the
  // transcript path encodes the worktree CWD, but the file lives under
  // the main repo's encoded path. Use `git rev-parse --git-common-dir`
  // to find the main repo root and re-encode.
  try {
    const gitCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: effectiveCwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim();

    const absoluteCommonDir = resolve(effectiveCwd, gitCommonDir);
    // For linked worktrees, git-common-dir is <repo>/.git/worktrees/<name>
    // so dirname gives <repo>/.git/worktrees — navigate up to the actual repo root
    let mainRepoRoot = dirname(absoluteCommonDir);
    if (mainRepoRoot.endsWith(join('.git', 'worktrees'))) {
      mainRepoRoot = dirname(dirname(mainRepoRoot));
    }
    // Resolve symlinks for consistent comparison (e.g. /tmp -> /private/tmp on macOS,
    // ecryptfs $HOME on Linux, autofs /home, etc.)
    try { mainRepoRoot = realpathSync(mainRepoRoot); } catch { /* keep as-is */ }

    const worktreeTop = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: effectiveCwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim();

    if (mainRepoRoot !== worktreeTop) {
      // basename handles `\` (Windows transcript_path) and `/` (POSIX).
      const sessionFile = basename(transcriptPath);
      if (sessionFile) {
        const projectsDir = join(getClaudeConfigDir(), 'projects');
        if (existsSync(projectsDir)) {
          const encodedMain = encodeProjectPath(mainRepoRoot);
          const resolvedPath = join(projectsDir, encodedMain, sessionFile);
          if (existsSync(resolvedPath)) return resolvedPath;
        }
      }
    }
  } catch {
    // Not in a git repo or git not available — skip
  }

  // No resolution found — return original path.
  // Callers should handle non-existent paths gracefully.
  return transcriptPath;
}
/**
 * Caller-visible workingDirectory labels for rejection errors (#3858).
 * Retain the original caller-supplied string; never substitute realpath.
 * Trusted root is basename-only so the full host path is not disclosed.
 */
function callerVisibleTrustedRootLabel(trustedRoot: string): string {
  const label = basename(trustedRoot);
  return label.length > 0 ? label : 'current repository';
}

function formatOutsideTrustedRootMessage(workingDirectory: string, trustedRoot: string): string {
  return (
    `workingDirectory '${workingDirectory}' ` +
    `is outside the trusted worktree root '${callerVisibleTrustedRootLabel(trustedRoot)}'.`
  );
}
function attachCanonicalWorkingDirectoryRoots(
  target: object,
  providedRoot: string,
  trustedRoot: string,
): void {
  canonicalWorkingDirectoryRoots.set(target, { providedRoot, trustedRoot });
}

export function getCanonicalWorkingDirectoryRoots(
  target: object,
): { providedRoot: string; trustedRoot: string } {
  const roots = canonicalWorkingDirectoryRoots.get(target);
  if (!roots) {
    throw new Error('canonical working directory roots are not attached');
  }
  return roots;
}

function canonicalRootAliases(root: string): string[] {
  if (root.length === 0) {
    return [];
  }
  const aliases = new Set<string>([root]);
  try {
    aliases.add(pathToFileURL(root).href);
  } catch {
    // Ignore roots that cannot be represented as file URLs.
  }
  try {
    const real = realpathSync(root);
    aliases.add(real);
    aliases.add(pathToFileURL(real).href);
  } catch {
    // Root may not exist on disk (synthetic test paths).
  }
  if (sep === '\\') {
    aliases.add(root.replaceAll('\\', '/'));
  }
  return [...aliases].sort((a, b) => b.length - a.length);
}

function redactCanonicalRoots(text: string, providedRoot: string, trustedRoot: string): string {
  let redacted = text;
  const roots = [...canonicalRootAliases(providedRoot), ...canonicalRootAliases(trustedRoot)]
    .sort((a, b) => b.length - a.length);
  for (const root of roots) {
    redacted = redacted.split(root).join('<redacted>');
  }
  return redacted;
}
function redactErrorStack(stack: string, providedRoot: string, trustedRoot: string): string {
  const newline = stack.includes('\r\n') ? '\r\n' : '\n';
  const lines = stack.split(/\r?\n/);
  if (lines.length <= 1) {
    return stack;
  }
  const [header, ...frames] = lines;
  return [header, ...frames.map((frame) => redactCanonicalRoots(frame, providedRoot, trustedRoot))].join(newline);
}



function foreignRepositoryResolution(
  providedRoot: string,
  trustedRoot: string,
  callerLabel: string,
): Extract<WorkingDirectoryResolution, { status: 'foreign_repository' }> {
  const resolution = {
    status: 'foreign_repository' as const,
    callerLabel,
  };
  attachCanonicalWorkingDirectoryRoots(resolution, providedRoot, trustedRoot);
  Object.defineProperty(resolution, 'toJSON', {
    enumerable: false,
    writable: false,
    configurable: false,
    value: (): { status: 'foreign_repository'; callerLabel: string } => ({
      status: 'foreign_repository',
      callerLabel,
    }),
  });
  return resolution;
}


/**
 * Validate that a workingDirectory is within the trusted git top-level.
 * The trusted root is derived from trustedDirectory() (process.cwd() when no
 * caller set one), NOT from user input.
 *
 * Always returns a git top-level — never a subdirectory.
 * This prevents .omc/state/ from being created in subdirectories (#576)
 * without widening submodule launches to their superproject.
 *
 * @param workingDirectory - User-supplied working directory
 * @returns The validated worktree root
 * @throws Error if workingDirectory is outside trusted root
 */
export function validateWorkingDirectory(workingDirectory?: string): string {
  const trusted = trustedDirectory();
  const trustedProbe = probeGitTopLevel(trusted);
  if (trustedProbe.status === 'probe_failed' || trustedProbe.status === 'git_missing') {
    throw new Error(formatGitProbeFailedMessage(trusted));
  }
  const trustedRoot = trustedProbe.status === 'ok' ? trustedProbe.root : trusted;

  if (!workingDirectory) {
    return trustedRoot;
  }

  // Resolve to absolute, relative to the trusted directory of this call
  const resolved = resolve(trusted, workingDirectory);

  let trustedRootReal: string;
  try {
    trustedRootReal = realpathSync(trustedRoot);
  } catch {
    trustedRootReal = trustedRoot;
  }

  // Try to resolve the provided directory to its literal git top-level.
  const providedProbe = probeGitTopLevel(resolved);

  if (providedProbe.status === 'ok') {
    // Git resolution succeeded — require exact worktree identity.
    const providedRoot = providedProbe.root;
    let providedRootReal: string;
    try {
      providedRootReal = realpathSync(providedRoot);
    } catch {
      throw new Error(`workingDirectory '${workingDirectory}' does not exist or is not accessible.`);
    }

    if (!sameCanonicalPath(providedRootReal, trustedRootReal)) {
      console.error('[worktree] workingDirectory resolved to different git worktree root, using trusted root', {
        workingDirectory: resolved,
        providedRoot: providedRootReal,
        trustedRoot: trustedRootReal,
      });
      return trustedRoot;
    }

    return providedRoot;
  }

  if (providedProbe.status === 'probe_failed' || providedProbe.status === 'git_missing') {
    throw new Error(formatGitProbeFailedMessage(workingDirectory));
  }

  // Git resolution found a non-repository directory.
  // Validate that the raw directory is under the trusted root before falling
  // back — otherwise reject it as truly outside (#576).
  let resolvedReal: string;
  try {
    resolvedReal = realpathSync(resolved);
  } catch {
    throw new Error(`workingDirectory '${workingDirectory}' does not exist or is not accessible.`);
  }

  const rel = relative(trustedRootReal, resolvedReal);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(formatOutsideTrustedRootMessage(workingDirectory, trustedRoot));
  }

  if (trustedRootReal === resolvedReal) {
    return trustedRoot;
  }

  // Git-backed sessions still normalize subdirectories to the repository
  // root. A git-less session has no repository root to normalize to, so keep
  // the explicitly requested directory; getOmcRoot() applies the stable
  // non-git anchor and prevents a per-directory .omc/ from being created.
  if (trustedProbe.status === 'ok') {
    return trustedRoot;
  }
  return resolvedReal;
}

/**
 * The project of a tool: the directory its session is bound to (its git root, or the directory itself outside git), or the host's
 * trusted project when no directory is given. A session in another repository reads and writes that repository.
 */
export function toolProjectRoot(workingDirectory?: string): string {
  return workingDirectory === undefined ? validateWorkingDirectory() : sessionProjectRoot(workingDirectory);
}

/**
 * The literal git toplevel of a session directory (a submodule stays its own project, never its superproject), or the
 * directory itself outside git or when the git probe fails. A directory that does not exist is refused: the process root
 * is never used in its place.
 */
function sessionProjectRoot(workingDirectory: string): string {
  const resolved = resolve(trustedDirectory(), workingDirectory);
  if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`workingDirectory '${workingDirectory}' does not exist or is not accessible.`);
  }
  return getGitTopLevel(resolved) ?? resolved;
}

/**
 * Resolve a state-tool workingDirectory with visible repository-boundary
 * failures. Git sessions may target the same repository or a linked worktree;
 * git-less sessions retain an explicit child directory while still rejecting
 * paths outside the trusted non-git context.
 */
export function resolveStateWorkingDirectory(workingDirectory?: string): string {
  const currentProbe = probeGitTopLevel(trustedDirectory());
  if (currentProbe.status === 'probe_failed' || currentProbe.status === 'git_missing') {
    throw new Error(formatGitProbeFailedMessage(trustedDirectory()));
  }

  if (currentProbe.status === 'ok') {
    if (!workingDirectory) return validateWorkingDirectoryOrLinkedWorktree();
    return validateWorkingDirectoryOrLinkedWorktree(workingDirectory);
  }

  if (!workingDirectory) return validateWorkingDirectoryOrLinkedWorktree();

  // Run the strict resolver first so a mixed git/non-git or foreign-repository
  // request cannot be silently substituted with the startup cwd.
  validateWorkingDirectoryOrLinkedWorktree(workingDirectory);
  const validated = validateWorkingDirectory(workingDirectory);
  return validated;
}

function getGitCommonDir(cwd: string): string | null {
  try {
    // --path-format=absolute is unknown before git 2.31, so the flag is not used here.
    // Without it git may print a path relative to cwd; resolve it against cwd.
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim();
    return realpathSync(resolve(cwd, commonDir));
  } catch {
    return null;
  }
}

/**
 * Result of resolving a caller-provided workingDirectory against the trusted
 * startup repository (#3858).
 *
 * - `ok`: the directory is usable as the wiki/root; `root` is either the
 *   trusted root (default, subdirectory, or non-repo directory under it) or an
 *   accepted same-repo/same-common-dir worktree root.
 * - `foreign_repository`: the directory belongs to a different git repository.
 *   Callers MUST NOT use it and MUST NOT silently fall back to the trusted
 *   root; they are expected to surface the rejection to their caller.
 *
 * Canonical roots are stored in a WeakMap keyed by the resolution or error
 * object. They are not own properties and cannot be recovered by
 * JSON.stringify, object spread, structuredClone, showHidden inspection,
 * or getOwnPropertyNames. Internal consumers use
 * `getCanonicalWorkingDirectoryRoots()`. Caller-visible text must use
 * `callerLabel` and a basename-only trusted-root label.
 */
export type WorkingDirectoryResolution =
  | { status: 'ok'; root: string }
  | {
      status: 'foreign_repository';
      callerLabel: string;
    };

/**
 * Typed error thrown when a workingDirectory resolves to a different git
 * repository than the trusted startup repository. The rejection must reach the
 * tool caller; it is never silently substituted (#3858).
 *
 * `.message` is the caller-visible contract: the original workingDirectory
 * label plus a basename-only trusted-root identity. Canonical roots are
 * WeakMap-only internal diagnostics. `callerLabel` is required and enumerable.
 */
export class ForeignWorkingDirectoryError extends Error {
  readonly callerLabel: string;

  constructor(providedRoot: string, trustedRoot: string, callerLabel: string) {
    super(
      `workingDirectory '${callerLabel}' belongs to a different repository than '${callerVisibleTrustedRootLabel(trustedRoot)}' and was not used. ` +
        `Cross-repository access is not permitted; pass a path inside the current repository or start the session there.`
    );
    this.name = 'ForeignWorkingDirectoryError';
    this.callerLabel = callerLabel;
    attachCanonicalWorkingDirectoryRoots(this, providedRoot, trustedRoot);
    Object.defineProperty(this, 'stack', {
      value: redactErrorStack(this.stack ?? `${this.name}: ${this.message}`, providedRoot, trustedRoot),
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }

  toJSON(): { name: string; message: string; callerLabel: string } {
    return {
      name: this.name,
      message: this.message,
      callerLabel: this.callerLabel,
    };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.stack ?? `${this.name}: ${this.message}`;
  }
}

/**
 * Resolve a workingDirectory while permitting linked git worktrees for the same
 * repository, returning a typed result (#3858).
 *
 * Same-root and linked-worktree (shared git common directory) directories
 * resolve to `ok` with the provided root. A directory inside a *different* git
 * repository resolves to `foreign_repository` — callers must reject it
 * visibly. Non-repo paths outside the trusted root are rejected by throwing,
 * matching validateWorkingDirectory. Generic git-probe failures (anything other
 * than confirmed executable-not-found ENOENT or `rev-parse` 128 not-a-repo)
 * fail closed — including omitted/empty workingDirectory — and never fall
 * through to trusted-root/subdir/non-repo gitless behavior.
 *
 * With `allowHome` and OMC_MEMORY=1, the home directory and a filesystem root
 * (after symlinks are expanded) resolve to themselves, even outside the trusted
 * root and even when they are their own git repository. Other directories
 * outside the trusted root, and other repositories, are still refused.
 */
export function resolveWorkingDirectoryOrLinkedWorktree(
  workingDirectory?: string,
  options: { allowHome?: boolean } = {},
): WorkingDirectoryResolution {
  const callerLabel = workingDirectory && workingDirectory.length > 0 ? workingDirectory : 'session cwd';
  const trusted = trustedDirectory();
  const trustedProbe = probeGitTopLevel(trusted);
  if (trustedProbe.status === 'probe_failed' || trustedProbe.status === 'git_missing') {
    throw new Error(formatGitProbeFailedMessage(callerLabel));
  }
  let trustedRoot = trusted;
  if (trustedProbe.status === 'ok') {
    trustedRoot = trustedProbe.root;
  } else if (trustedProbe.status === 'not_a_repository') {
    let cwdReal = trusted;
    try {
      cwdReal = realpathSync(cwdReal);
    } catch {
      cwdReal = trusted;
    }
    if (existsSync(join(cwdReal, '.git')) && !isBareRepository(cwdReal)) {
      throw new Error(formatGitProbeFailedMessage(callerLabel));
    }
    trustedRoot = trusted;
  }

  if (!workingDirectory) {
    return { status: 'ok', root: trustedRoot };
  }

  const resolved = resolve(trusted, workingDirectory);

  let trustedRootReal: string;
  try {
    trustedRootReal = realpathSync(trustedRoot);
  } catch {
    trustedRootReal = trustedRoot;
  }

  // The library scope writes nothing into the home directory or a filesystem root, so they are accepted before git is
  // asked about them. The session's own directory was already probed above.
  if (options.allowHome && memorySwitch('memory', process.env) && isHomeOrFilesystemRoot(resolved)) {
    const real = canonicalizeExistingPath(resolved);
    if (real !== null) return { status: 'ok', root: real };
  }

  const providedProbe = probeGitTopLevel(resolved);

  if (providedProbe.status === 'ok') {
    const providedRoot = providedProbe.root;
    let providedRootReal: string;
    try {
      providedRootReal = realpathSync(providedRoot);
    } catch {
      throw new Error(`workingDirectory '${workingDirectory}' does not exist or is not accessible.`);
    }

    if (sameCanonicalPath(providedRootReal, trustedRootReal)) {
      return { status: 'ok', root: providedRoot };
    }

    const trustedCommonDir = getGitCommonDir(trustedRoot);
    const providedCommonDir = getGitCommonDir(providedRoot);
    if (trustedCommonDir && providedCommonDir && sameCanonicalPath(providedCommonDir, trustedCommonDir)) {
      return { status: 'ok', root: providedRoot };
    }

    // Different repository (#3858): reject visibly instead of silently
    // substituting the trusted root.
    return foreignRepositoryResolution(providedRootReal, trustedRootReal, workingDirectory);
  }
  if (providedProbe.status === 'probe_failed' || providedProbe.status === 'git_missing') {
    throw new Error(formatGitProbeFailedMessage(workingDirectory));
  }

  let resolvedReal: string;
  try {
    resolvedReal = realpathSync(resolved);
  } catch {
    throw new Error(`workingDirectory '${workingDirectory}' does not exist or is not accessible.`);
  }

  if (
    providedProbe.status === 'not_a_repository' &&
    existsSync(join(resolvedReal, '.git')) &&
    !isBareRepository(resolvedReal)
  ) {
    throw new Error(formatGitProbeFailedMessage(workingDirectory));
  }

  const gitMetadataDir = findGitMetadataDir(resolvedReal);
  if (gitMetadataDir) {
    let gitMetadataReal = gitMetadataDir;
    try {
      gitMetadataReal = realpathSync(gitMetadataDir);
    } catch {
      gitMetadataReal = gitMetadataDir;
    }
    // A bare container's .git file is not a broken repository of this directory.
    if (!sameCanonicalPath(gitMetadataReal, trustedRootReal) && !isBareRepository(gitMetadataReal)) {
      throw new Error(formatGitProbeFailedMessage(workingDirectory));
    }
  }

  const rel = relative(trustedRootReal, resolvedReal);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(formatOutsideTrustedRootMessage(workingDirectory, trustedRoot));
  }

  return { status: 'ok', root: trustedRoot };
}

/**
 * Validate a workingDirectory while permitting linked git worktrees for the
 * same repository.
 *
 * This preserves validateWorkingDirectory's default cwd behavior and its
 * same-root/subdirectory normalization, but allows a per-call directory to
 * resolve to a sibling manual `git worktree` when both worktrees share the
 * same git common directory. A directory inside a different git repository is
 * rejected with ForeignWorkingDirectoryError instead of silently falling back
 * to the trusted startup cwd (#3858); non-repo paths outside the trusted root
 * are rejected by throwing.
 */
export function validateWorkingDirectoryOrLinkedWorktree(workingDirectory?: string): string {
  const resolution = resolveWorkingDirectoryOrLinkedWorktree(workingDirectory);
  if (resolution.status === 'foreign_repository') {
    const roots = getCanonicalWorkingDirectoryRoots(resolution);
    throw new ForeignWorkingDirectoryError(
      roots.providedRoot,
      roots.trustedRoot,
      resolution.callerLabel,
    );
  }
  return resolution.root;
}

/**
 * The omc root that `omc budget` and `omc graph run` use for `cwd`: the same root the budget hook resolves
 * (resolveOmcStateRoot in scripts/lib/state-root.mjs). A subdirectory resolves to the project root, with the
 * git toplevel as the anchor.
 */
export function budgetOmcRoot(cwd: string): string {
  const worktreeRoot = (process.env.OMC_STATE_DIR ? getGitTopLevel(cwd) : getWorktreeRoot(cwd)) ?? cwd;
  return getOmcRoot(worktreeRoot);
}
