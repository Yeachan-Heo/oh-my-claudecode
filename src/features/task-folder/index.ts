/**
 * Task folders: one folder per task, holding one git worktree ("copy") per repository of a multi-repo workspace.
 *
 * `createTaskFolder` builds the folder and writes its `.omc-workspace` marker, which lists every copy. `removeTaskFolder`
 * runs every check before it removes anything, and runs them again before each later copy. It removes one copy at a
 * time, and the marker drops a copy only after that copy is gone, so an interrupted removal is finished by running the
 * command again.
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadConfig } from '../../config/loader.js';
import { resolveBaseCommit, resolveForkSource } from '../../cli/commands/fork-source.js';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { hiddenChanges, localOnlyFiles, omcLocalEntries } from '../../lib/local-only-files.js';
import { linkNodeModules, unlinkNodeModules } from '../../lib/node-modules-link.js';
import { processCwds } from '../../lib/process-cwd.js';
import {
  createWorkspaceCopies,
  resolveWorkspaceRepos,
  strayFolderEntries,
  WorkspaceCopyError,
  type WorkspaceCopy,
  type WorkspaceCopyPlan,
  type WorkspaceRepo,
} from '../../lib/workspace-copies.js';
import { shellQuote, submoduleBlocker, validateWorktreeRemovalTarget } from '../../lib/worktree-cleanup-safety.js';
import {
  getOmcRoot,
  findWorkspaceRoot,
  readWorkspaceMarkerConfig,
  WORKSPACE_MARKER,
  type WorkspaceMarkerConfig,
} from '../../lib/worktree-paths.js';
import { parseRemoteUrl } from '../../providers/index.js';

/** The `task` field of the marker. `repoRoot` is stored relative to `workspaceRoot`; `path` is absolute. */
type TaskState = NonNullable<WorkspaceMarkerConfig['task']>;

/** Copy as read from the marker: `repoRoot` is resolved against the workspace before use. */
type TaskCopy = WorkspaceCopy;

export class TaskFolderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskFolderError';
  }
}

export interface TaskFolderCreateOptions {
  /** Task name; it is sanitized to lowercase words joined by "-". */
  name: string;
  /** Directory the command runs from. The workspace is found from here. */
  cwd: string;
  /** Repository folder names under the workspace; default: the `repos` list of the workspace marker. */
  repos?: string[];
  /** Base: `origin/<branch>` starts from origin's branch; a bare name is tried on origin, then locally. */
  base?: string;
  /** Branch created in each repository; default feat/<name>. */
  branch?: string;
  /** Folder that holds the `task` directory; default ~/Workspace/omc-worktrees. */
  path?: string;
}

export interface TaskFolderCreateResult {
  folder: string;
  branch: string;
  copies: WorkspaceCopy[];
  /** Lines that describe what was chosen, for example the workspace in use. */
  notes: string[];
  warnings: string[];
}

export interface TaskFolderRemoveOptions {
  /** Absolute path, a relative path (it has a separator), a folder name under ~/Workspace/omc-worktrees/task, or the task name when only one folder has it. */
  target: string;
  /** Directory the command runs from; the folder cannot be removed from inside itself. */
  cwd: string;
}

export interface TaskFolderRemoveResult {
  folder: string;
  removed: boolean;
  /** Reasons that stopped the removal, one per row. Empty when removed. */
  blockers: string[];
  /** Copies whose removal finished in this call: all of them when the folder is removed, the ones before the stop otherwise. */
  copiesRemoved: number;
  /** False only when the removal stopped before its first removal step: no node_modules link, copy worktree or branch was touched. */
  removalStarted: boolean;
  notes: string[];
  warnings: string[];
}

interface Notices {
  notes: string[];
  warnings: string[];
}

interface ListedWorktree {
  path: string;
  head: string;
  locked: boolean;
  /** Full ref of the branch the worktree has checked out, or null when detached. */
  branch: string | null;
}

type Listings = Map<string, ListedWorktree[] | null>;

interface GitRun {
  ok: boolean;
  stdout: string;
  stderr: string;
}

const GIT_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const LIST_LIMIT = 5;
const NAME_LIMIT = 48;
const TASK_DIR = 'task';
const OMC_DIR = '.omc';
const CLAUDE_DIR = '.claude';
const LOCAL_SETTINGS = 'settings.local.json';
const TASK_LABEL = 'task folder';
const ORIGIN_HEAD = 'refs/remotes/origin/HEAD';
const ORIGIN_PREFIX = 'refs/remotes/origin/';
const NO_PROMPT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const PROCESS_WARNING = 'Running processes could not be checked. Close agents working in a copy before you remove it.';
const OPERATION_FILES = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'sequencer'];
/** Link reasons that leave a copy without packages; the other reasons are silent by design. */
const LINK_WARNING_REASONS = new Set(['workspaces', 'different_dependencies', 'no_node_modules', 'not_ignored', 'failed']);
const NO_WORKSPACE =
  "No .omc-workspace file found. Create one in the folder that holds your repositories: echo '{}' > .omc-workspace";
const REPOS_REQUIRED =
  'Name the repositories: omc worktree create <name> --repos backend,frontend, or add "repos" to .omc-workspace';

/** Git calls read the repository the command names, never one that a hook exported through the environment. */
function gitEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) {
    delete env[key];
  }
  return env;
}

/**
 * Every call runs without the repository's core.fsmonitor program, so no status check runs it. The setting also reaches
 * the git processes that the call starts.
 */
function runGit(
  cwd: string,
  args: string[],
  options: { timeout?: number; env?: Record<string, string>; input?: string } = {},
): GitRun {
  const run = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env: gitEnv(options.env ?? {}),
    input: options.input,
    encoding: 'utf8',
    timeout: options.timeout ?? GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    // spawnSync drops `input` when stdin is 'ignore', so stdin is piped whenever there is input.
    stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return {
    ok: run.status === 0 && !run.error,
    stdout: run.stdout ?? '',
    stderr: (run.stderr ?? '').trim(),
  };
}

function gitText(cwd: string, args: string[]): string | null {
  const run = runGit(cwd, args);
  return run.ok ? run.stdout.trim() : null;
}

function commitOf(repoRoot: string, ref: string): string | null {
  return gitText(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
}

function originUrl(repoRoot: string): string | null {
  return gitText(repoRoot, ['remote', 'get-url', 'origin']);
}

/** The GitHub repository of origin, or null when origin is missing or points elsewhere. */
function originGitHub(repoRoot: string): { owner: string; repo: string } | null {
  const url = originUrl(repoRoot);
  if (url === null) return null;
  const parsed = parseRemoteUrl(url);
  return parsed?.provider === 'github' ? { owner: parsed.owner, repo: parsed.repo } : null;
}

/** Real path of an existing path, or of a missing one resolved through its nearest existing ancestor. */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
  }
}

function samePath(left: string, right: string): boolean {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when `child` is `parent` or lies under it, compared by real location. */
function within(parent: string, child: string): boolean {
  const rel = relative(canonicalPath(parent), canonicalPath(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function existsOnDisk(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Workspace errors are shown as they are; any other error keeps its type. */
function wrapError(error: unknown): unknown {
  return error instanceof WorkspaceCopyError ? new TaskFolderError(error.message) : error;
}

function defaultWorktreesRoot(): string {
  return join(homedir(), 'Workspace', 'omc-worktrees');
}

/** Lowercase words joined by "-", at most NAME_LIMIT characters. */
function taskName(raw: string): string {
  const name = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, NAME_LIMIT)
    .replace(/-+$/, '');
  if (name === '') throw new TaskFolderError(`The name "${raw}" has no letters or digits to use`);
  return name;
}

function listWorktrees(repoRoot: string): ListedWorktree[] | null {
  const run = runGit(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!run.ok) return null;
  const listed: ListedWorktree[] = [];
  let current: ListedWorktree | null = null;
  for (const line of run.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), head: '', locked: false, branch: null };
      listed.push(current);
    } else if (line === '') {
      current = null;
    } else if (current !== null) {
      if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length);
      else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length);
      else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
    }
  }
  return listed;
}

function listingOf(repoRoot: string, listings: Listings): ListedWorktree[] | null {
  if (!listings.has(repoRoot)) listings.set(repoRoot, listWorktrees(repoRoot));
  return listings.get(repoRoot) ?? null;
}

/** Rows for one owner: at most LIST_LIMIT items, then "and more". */
function listRows(owner: string, items: string[], describe: (item: string) => string): string[] {
  const rows = items.slice(0, LIST_LIMIT).map((item) => `${owner}: ${describe(item)}`);
  if (items.length > LIST_LIMIT) rows.push(`${owner}: and more`);
  return rows;
}

/** Number of entries in `git status --porcelain=v1 -z`; a rename or copy carries its origin path as a field of its own. */
function countStatusEntries(output: string): number {
  const fields = output.split('\0');
  let count = 0;
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (field.length < 4) continue;
    count++;
    if (field[0] === 'R' || field[0] === 'C') index++;
  }
  return count;
}

/** Reads the `task` field, or null when the folder has no marker or the field does not match what create writes. */
function readTask(folder: string): TaskState | null {
  const task: unknown = readWorkspaceMarkerConfig(folder).task;
  return validTask(task, folder) ? task : null;
}

function validTask(value: unknown, folder: string): value is TaskState {
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.name !== 'string') return false;
  if (typeof value.workspaceRoot !== 'string' || !isAbsolute(value.workspaceRoot) || !Array.isArray(value.copies)) {
    return false;
  }
  return value.copies.every(
    (copy: unknown) =>
      isRecord(copy) &&
      typeof copy.name === 'string' &&
      typeof copy.repoRoot === 'string' &&
      typeof copy.path === 'string' &&
      isAbsolute(copy.path) &&
      samePath(dirname(copy.path), folder) &&
      (copy.branch === null || typeof copy.branch === 'string') &&
      typeof copy.baseCommit === 'string',
  );
}

function notTaskFolder(folder: string): TaskFolderError {
  return new TaskFolderError(`Not a task folder made by omc worktree create: ${folder}`);
}

function writeTaskMarker(folder: string, marker: WorkspaceMarkerConfig): void {
  atomicWriteJsonSync(join(folder, WORKSPACE_MARKER), marker);
}

/** Repository folders for a new task: --repos, then the workspace marker, then the copies of the task folder started from. */
function resolveRepos(workspace: string, requested: string[] | undefined, fromTask: TaskState | null): WorkspaceRepo[] {
  const marker = readWorkspaceMarkerConfig(workspace);
  let names: string[];
  if (requested !== undefined && requested.length > 0) names = requested;
  else if (marker.repos !== undefined && marker.repos.length > 0) names = marker.repos;
  else if (fromTask !== null && fromTask.copies.length > 0) names = fromTask.copies.map((copy) => copy.repoRoot);
  else throw new TaskFolderError(REPOS_REQUIRED);
  try {
    return resolveWorkspaceRepos(workspace, names);
  } catch (error) {
    throw wrapError(error);
  }
}

/** Commit a new copy of `repo` starts from. Errors end the command before any copy is made. */
function chooseBase(repo: WorkspaceRepo, requested: string | undefined, out: Notices): string {
  if (requested !== undefined && requested.startsWith('origin/')) {
    const sha = originBranch(repo, requested.slice('origin/'.length), out);
    if (sha === null) throw new TaskFolderError(`${repo.name}: ${requested} does not exist on origin after fetching`);
    return sha;
  }
  const fork = forkBase(repo, requested, out);
  if (fork !== null) return fork;
  if (requested !== undefined) {
    const sha = originBranch(repo, requested, out) ?? commitOf(repo.repoRoot, `refs/heads/${requested}`);
    if (sha === null) throw new TaskFolderError(`${repo.name}: no origin/${requested} and no local branch ${requested}`);
    return sha;
  }
  const originHead = gitText(repo.repoRoot, ['symbolic-ref', '--quiet', ORIGIN_HEAD]);
  if (originHead !== null && originHead.startsWith(ORIGIN_PREFIX)) {
    const sha = originBranch(repo, originHead.slice(ORIGIN_PREFIX.length), out);
    if (sha !== null) return sha;
  }
  out.warnings.push(`${repo.name}: no origin default branch, starting from the current commit`);
  const head = commitOf(repo.repoRoot, 'HEAD');
  if (head === null) throw new TaskFolderError(`${repo.name}: the repository has no commit to start from`);
  return head;
}

/** The fork source of a GitHub origin: its branch when one is found, else null (origin is used). */
function forkBase(repo: WorkspaceRepo, requested: string | undefined, out: Notices): string | null {
  const origin = originGitHub(repo.repoRoot);
  if (origin === null) return null;
  const source = resolveForkSource(repo.repoRoot, origin.owner, origin.repo);
  if (source === null) return null;
  if (!('target' in source)) {
    out.warnings.push(`${repo.name}: could not check whether origin is a fork, starting from origin`);
    return null;
  }
  try {
    const base = resolveBaseCommit(repo.repoRoot, source.remote, requested);
    out.notes.push(`${repo.name}: fork detected, starting from ${source.target} ${base.base} (${base.sha.slice(0, 7)})`);
    return base.sha;
  } catch (error) {
    const branch = requested ?? 'the default branch';
    throw new TaskFolderError(`${repo.name}: could not fetch ${branch} from ${source.target}: ${errorMessage(error)}`);
  }
}

/**
 * origin/<branch> after a fetch of that branch. A failed fetch falls back to the last fetched branch, with a warning.
 * Returns null when origin has no such branch.
 */
function originBranch(repo: WorkspaceRepo, branch: string, out: Notices): string | null {
  if (branch === '' || branch.startsWith('-')) throw new TaskFolderError(`${repo.name}: "${branch}" is not a branch name`);
  const ref = `refs/remotes/origin/${branch}`;
  if (originUrl(repo.repoRoot) !== null) {
    const fetched = runGit(repo.repoRoot, ['fetch', 'origin', branch], { timeout: FETCH_TIMEOUT_MS, env: NO_PROMPT_ENV });
    if (!fetched.ok) {
      out.warnings.push(
        commitOf(repo.repoRoot, ref) !== null
          ? `${repo.name}: fetch failed, using the last fetched ${branch}`
          : `${repo.name}: fetch failed: ${fetched.stderr || 'git fetch did not finish'}`,
      );
    }
  }
  return commitOf(repo.repoRoot, ref);
}

function linkingEnabled(cwd: string): boolean {
  try {
    return loadConfig(cwd).team?.ops?.linkNodeModules !== false;
  } catch (error) {
    throw new TaskFolderError(`The configuration cannot be read: ${errorMessage(error)}`);
  }
}

/** Claims the folder with an exclusive mkdir, so two creates with one name cannot share it. */
function claimFolder(folder: string): void {
  try {
    mkdirSync(dirname(folder), { recursive: true });
    mkdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new TaskFolderError(`The task folder already exists: ${folder}`);
    }
    throw new TaskFolderError(`The task folder could not be created: ${folder} (${errorMessage(error)})`);
  }
}

/**
 * Creates the copies, or none: createWorkspaceCopies removes what it made when one copy fails.
 * The folder claimed by the caller is removed with them when it is empty.
 */
function createCopies(folder: string, plans: WorkspaceCopyPlan[]): WorkspaceCopy[] {
  try {
    return createWorkspaceCopies(folder, plans);
  } catch (error) {
    if (existsOnDisk(folder) && readdirSync(folder).length === 0) rmdirSync(folder);
    throw wrapError(error);
  }
}

/**
 * Writes the marker of a new folder. When that fails, the copies are removed again, as after a git failure.
 * Each copy's repoRoot is stored relative to the workspace root, which is stored as an absolute path.
 */
function recordTask(folder: string, workspace: string, name: string, copies: WorkspaceCopy[]): void {
  const realWorkspace = realpathSync(workspace);
  const task: TaskState = {
    schemaVersion: 1,
    name,
    workspaceRoot: realWorkspace,
    createdAt: new Date().toISOString(),
    copies: copies.map((copy) => ({ ...copy, repoRoot: relative(realWorkspace, copy.repoRoot) })),
  };
  try {
    writeTaskMarker(folder, { repos: copies.map((copy) => copy.name), task });
  } catch (error) {
    const leftovers = rollbackCopies(folder, copies);
    const suffix = leftovers.length > 0 ? ` (not removed: ${leftovers.join(', ')})` : '';
    throw new TaskFolderError(`The marker could not be written: ${errorMessage(error)}${suffix}`);
  }
}

/** Removes copies made by one create call, and the folder when it is then empty. Returns what stays. */
function rollbackCopies(folder: string, copies: WorkspaceCopy[]): string[] {
  const leftovers: string[] = [];
  for (const copy of copies) {
    if (!runGit(copy.repoRoot, ['worktree', 'remove', copy.path]).ok) {
      leftovers.push(copy.path);
      continue;
    }
    if (copy.branch === null) continue;
    const ref = `refs/heads/${copy.branch}`;
    if (commitOf(copy.repoRoot, ref) === copy.baseCommit) {
      if (!runGit(copy.repoRoot, ['update-ref', '-d', ref, copy.baseCommit]).ok) leftovers.push(`${ref} in ${copy.name}`);
    }
  }
  try {
    rmdirSync(folder);
  } catch {
    if (existsOnDisk(folder)) leftovers.push(folder);
  }
  return leftovers;
}

function linkCopies(copies: WorkspaceCopy[], out: Notices): void {
  for (const copy of copies) {
    const result = linkNodeModules(copy.repoRoot, copy.path);
    if (result.linked) {
      out.notes.push(`${copy.name}: node_modules linked to ${copy.repoRoot}; do not install there`);
    } else if (LINK_WARNING_REASONS.has(result.reason)) {
      out.warnings.push(`${copy.name}: node_modules not linked (${result.reason}). Install dependencies there before you run tests.`);
    }
  }
}

/**
 * Creates a task folder with one copy per repository. Nothing is left behind when a step fails:
 * the copies are removed again, and the folder only when this call made it.
 */
export function createTaskFolder(options: TaskFolderCreateOptions): TaskFolderCreateResult {
  const name = taskName(options.name);
  const cwd = resolve(options.cwd);
  const out: Notices = { notes: [], warnings: [] };

  const start = findWorkspaceRoot(cwd);
  if (start === null) throw new TaskFolderError(NO_WORKSPACE);
  const fromTask = readTask(start);
  let workspace = start;
  if (fromTask !== null) {
    workspace = fromTask.workspaceRoot;
    if (!isDirectory(workspace)) {
      throw new TaskFolderError(`The workspace of this task folder no longer exists: ${workspace}`);
    }
    out.notes.push(`Using the workspace ${workspace}`);
  }

  const repos = resolveRepos(workspace, options.repos, fromTask);
  const root = resolve(cwd, options.path ?? defaultWorktreesRoot());
  const folder = join(root, TASK_DIR, `${basename(workspace)}-${name}`);
  if (existsOnDisk(folder)) throw new TaskFolderError(`The task folder already exists: ${folder}`);

  const branch = options.branch ?? `feat/${name}`;
  const linked = linkingEnabled(cwd);
  const plans: WorkspaceCopyPlan[] = repos.map((repo) => ({
    ...repo,
    baseCommit: chooseBase(repo, options.base, out),
    branch,
  }));

  claimFolder(folder);
  const copies = createCopies(folder, plans);
  recordTask(folder, workspace, name, copies);
  if (linked) linkCopies(copies, out);
  return { folder, branch, copies, notes: out.notes, warnings: out.warnings };
}

/**
 * Finds the task folder for `target`: a path (absolute, or relative to `cwd` when it has a separator), a folder name,
 * or a task name that only one folder has.
 */
function findTaskFolder(target: string, cwd: string): string {
  if (isAbsolute(target) || /[\\/]/.test(target)) {
    const folder = resolve(cwd, target);
    if (readTask(folder) === null) throw notTaskFolder(folder);
    return folder;
  }
  const root = join(defaultWorktreesRoot(), TASK_DIR);
  const matches: string[] = [];
  for (const dir of listDirectories(root)) {
    const task = readTask(dir);
    if (basename(dir) === target && task === null) throw notTaskFolder(dir);
    if (basename(dir) === target || task?.name === target) matches.push(dir);
  }
  if (matches.length === 0) throw new TaskFolderError(`No task folder named ${target} in ${root}`);
  if (matches.length > 1) throw new TaskFolderError(`Several task folders match ${target}:\n  ${matches.join('\n  ')}`);
  return matches[0];
}

function listDirectories(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

/** Rows that block removing a copy. Everything is checked; nothing is changed. */
function copyBlockers(folder: string, workspace: string, copy: TaskCopy, listings: Listings): string[] {
  const label = copy.name;
  const repoRoot = resolve(workspace, copy.repoRoot);
  const listed = listingOf(repoRoot, listings);
  if (listed === null) {
    return [
      existsOnDisk(repoRoot)
        ? `${label}: git could not list the worktrees of this repository`
        : `${label}: repository ${repoRoot} does not exist; the workspace may have moved`,
    ];
  }
  const entry = listed.find((item) => samePath(item.path, copy.path));
  if (!existsOnDisk(copy.path)) return missingCopyRows(label, repoRoot, entry);
  if (entry === undefined) {
    return [`${label}: git does not list this directory as a worktree; delete it by hand: ${copy.path}`];
  }
  try {
    validateWorktreeRemovalTarget({ candidatePath: copy.path, expectedRoots: [folder], mainRepoRoots: [repoRoot] });
  } catch (error) {
    return [`${label}: ${errorMessage(error)}`];
  }
  const rows: string[] = [];
  if (entry.locked) rows.push(`${label}: locked as a worktree`);
  if (!sharesRepository(copy.path, repoRoot)) rows.push(`${label}: its .git points to another repository`);
  rows.push(...dirtyRows(label, copy.path));
  rows.push(...submoduleRows(label, copy.path));
  const nested = listed.find((other) => !samePath(other.path, copy.path) && within(copy.path, other.path));
  if (nested !== undefined) rows.push(`${label}: contains another worktree: ${nested.path}`);
  rows.push(...commitRows(label, copy.path));
  rows.push(...localRows(label, copy.path, repoRoot));
  return rows;
}

/** A copy whose directory is gone: removable unless git holds a lock or its commit is only in that copy. */
function missingCopyRows(label: string, repoRoot: string, entry: ListedWorktree | undefined): string[] {
  if (entry === undefined) return [];
  if (entry.locked) return [`${label}: locked as a worktree`];
  const onlyHere = runGit(repoRoot, ['rev-list', '--max-count=1', entry.head, '--not', '--branches', '--tags', '--remotes']);
  if (!onlyHere.ok) return [`${label}: git could not check the commits of this copy`];
  if (onlyHere.stdout.trim() === '') return [];
  return [`${label}: directory is missing and commit ${entry.head.slice(0, 7)} exists only in this copy`];
}

function sharesRepository(copyPath: string, repoRoot: string): boolean {
  const own = gitText(copyPath, ['rev-parse', '--git-common-dir']);
  const main = gitText(repoRoot, ['rev-parse', '--git-common-dir']);
  if (own === null || main === null) return false;
  return samePath(resolve(copyPath, own), resolve(repoRoot, main));
}

function dirtyRows(label: string, copyPath: string): string[] {
  // Submodule changes count too, whatever diff.ignoreSubmodules or submodule.<name>.ignore say.
  const status = runGit(copyPath, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none']);
  if (!status.ok) return [`${label}: git status failed; check this copy by hand`];
  const rows: string[] = [];
  const count = countStatusEntries(status.stdout);
  if (count > 0) rows.push(`${label}: ${count} uncommitted or untracked ${count === 1 ? 'file' : 'files'}`);
  rows.push(...hiddenRows(label, copyPath));
  const gitDir = gitText(copyPath, ['rev-parse', '--git-dir']);
  if (gitDir === null) {
    rows.push(`${label}: git could not read this copy; check it by hand`);
    return rows;
  }
  const dir = resolve(copyPath, gitDir);
  const operation = OPERATION_FILES.find((name) => existsSync(join(dir, name)));
  if (operation !== undefined) rows.push(`${label}: operation in progress: ${operation}`);
  return rows;
}

/** Paths that git status does not show because they are marked skip-worktree or assume-unchanged. */
function hiddenRows(label: string, copyPath: string): string[] {
  try {
    return listRows(label, hiddenChanges(copyPath), (path) => `${path} is marked skip-worktree or assume-unchanged`);
  } catch {
    return [`${label}: git could not list the index of this copy; check it by hand`];
  }
}

/** Submodules that would stop git from removing the copy, or whose files git would delete with it. */
function submoduleRows(label: string, copyPath: string): string[] {
  const reason = submoduleBlocker(copyPath);
  return reason === null ? [] : [`${label}: ${reason}`];
}

/** Commits that no branch, tag or remote branch holds: they exist only in this copy. */
function commitRows(label: string, copyPath: string): string[] {
  const run = runGit(copyPath, ['rev-list', '--max-count=1', 'HEAD', '--not', '--branches', '--tags', '--remotes']);
  if (!run.ok) return [`${label}: git could not check the commits of this copy`];
  const sha = run.stdout.trim();
  return sha === '' ? [] : [`${label}: commit ${sha.slice(0, 7)} exists only in this copy`];
}

/**
 * The git directory of a copy, found through the `gitdir` file git keeps under the repository's worktrees. The copy's
 * own directory may already be gone; this entry stays until git removes the copy.
 */
function copyAdminDir(repoRoot: string, copyPath: string): string | null {
  const common = gitText(repoRoot, ['rev-parse', '--git-common-dir']);
  if (common === null) return null;
  for (const dir of listDirectories(join(resolve(repoRoot, common), 'worktrees'))) {
    let link: string;
    try {
      link = readFileSync(join(dir, 'gitdir'), 'utf8').trim();
    } catch {
      continue;
    }
    // A relative gitdir (worktree.useRelativePaths) is relative to the admin directory.
    if (samePath(dirname(resolve(dir, link)), copyPath)) return dir;
  }
  return null;
}

/**
 * The commits that only the copy's reflog holds: no branch, tag or remote reaches them. Removing the copy drops its
 * reflog, so they are then reachable from nothing. Names the tips of that history, the newest commit of each line, and
 * the command that keeps one. A warning, not a blocker: amend and rebase leave such commits too.
 */
function reflogWarning(label: string, repoRoot: string, copyPath: string): string | null {
  const admin = copyAdminDir(repoRoot, copyPath);
  if (admin === null) return `${label}: git could not read the reflog of this copy`;
  const reflog = runGit(repoRoot, ['--git-dir', admin, 'reflog', 'show', '--format=%H', 'HEAD']);
  if (!reflog.ok) return `${label}: git could not read the reflog of this copy`;
  const run = runGit(
    repoRoot,
    ['--git-dir', admin, 'rev-list', '--parents', '--stdin', '--not', '--branches', '--tags', '--remotes'],
    { input: reflog.stdout },
  );
  if (!run.ok) return `${label}: git could not check the reflog of this copy`;
  const commits = run.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.split(' '));
  const parents = new Set(commits.flatMap(([, ...rest]) => rest));
  const tips = commits.map(([sha]) => sha).filter((sha) => !parents.has(sha));
  if (tips.length === 0) return null;
  const many = tips.length > 1;
  return (
    `${label}: ${many ? 'commits' : 'commit'} ${tips.join(', ')} ${many ? 'are' : 'is'} only in this copy's reflog; ` +
    `removing the copy drops ${many ? 'them' : 'it'}. To keep ${many ? 'one' : 'it'}, run: git -C ${shellQuote(repoRoot)} branch <name> <sha>`
  );
}

function localRows(label: string, copyPath: string, repoRoot: string): string[] {
  try {
    return listRows(label, localOnlyFiles(copyPath, repoRoot), (path) => `${path} exists only here`);
  } catch {
    return [`${label}: git could not list ignored files; check this copy by hand`];
  }
}

/** Processes, leftover files and team state that would be lost with the folder. */
function folderBlockers(folder: string, copyNames: string[], warnings: string[]): string[] {
  return [
    ...processRows(folder, warnings),
    ...contentRows(folder, [...copyNames, OMC_DIR, WORKSPACE_MARKER]),
    ...teamRows(folder),
  ];
}

function processRows(folder: string, warnings: string[]): string[] {
  const processes = processCwds();
  if (!processes.complete && !warnings.includes(PROCESS_WARNING)) warnings.push(PROCESS_WARNING);
  const inside = processes.cwds.filter((cwd) => within(folder, cwd));
  return listRows(TASK_LABEL, inside, (cwd) => `a process works in ${cwd}`);
}

/** Files in `.omc` and in the folder itself that are not in `allowed`. */
function contentRows(folder: string, allowed: string[]): string[] {
  return [
    ...listRows(TASK_LABEL, omcLocalEntries(join(folder, OMC_DIR)), (path) => `${path} exists only here`),
    ...listRows(TASK_LABEL, strayFolderEntries(folder, allowed), (path) => `${path} exists only here`),
  ];
}

/**
 * Team state of the folder. A config whose leader works in the folder blocks; so does an unreadable config when its
 * state directory lies in the folder.
 */
function teamRows(folder: string): string[] {
  const teamRoot = join(getOmcRoot(folder), 'state', 'team');
  const rows: string[] = [];
  for (const team of readdirOrEmpty(teamRoot)) {
    const config = join(teamRoot, team, 'config.json');
    if (!existsOnDisk(config)) continue;
    let leader: unknown;
    try {
      const data: unknown = JSON.parse(readFileSync(config, 'utf8'));
      leader = isRecord(data) ? data.leader_cwd : undefined;
    } catch {
      if (within(folder, teamRoot)) rows.push(`${TASK_LABEL}: team ${team} config cannot be read`);
      continue;
    }
    if (typeof leader === 'string' && within(folder, leader)) {
      rows.push(`${TASK_LABEL}: team ${team} has its leader in this folder`);
    }
  }
  return rows;
}

function readdirOrEmpty(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function blockersOf(folder: string, task: TaskState, warnings: string[]): string[] {
  const listings: Listings = new Map();
  const copyRows = task.copies.flatMap((copy) => copyBlockers(folder, task.workspaceRoot, copy, listings));
  return [...copyRows, ...folderBlockers(folder, task.copies.map((copy) => copy.name), warnings)];
}

/**
 * Deletes the branch only while it points at the base commit and no worktree of the repository has it checked out.
 * Returns the note to print, or null.
 */
function deleteBranch(repoRoot: string, name: string, branch: string, baseCommit: string): string | null {
  const ref = `refs/heads/${branch}`;
  const tip = commitOf(repoRoot, ref);
  if (tip === null) return null;
  if (tip !== baseCommit) return `Kept branch ${branch} in ${name}: it has commits`;
  // Listed again: the copy being removed no longer counts as a holder of the branch.
  const listed = listWorktrees(repoRoot);
  if (listed === null) throw new TaskFolderError(`${name}: git could not list the worktrees of this repository`);
  const holder = listed.find((item) => item.branch === ref);
  if (holder !== undefined) return `Kept branch ${branch} in ${name}: it is checked out in ${holder.path}`;
  const run = runGit(repoRoot, ['update-ref', '-d', ref, baseCommit]);
  if (!run.ok) throw new TaskFolderError(`${name}: could not delete branch ${branch}: ${run.stderr}`);
  return null;
}

/** Removes one copy: its node_modules links, its worktree without --force, then its branch. */
function removeCopy(folder: string, workspace: string, copy: TaskCopy, out: Notices, progress: { started: boolean }): void {
  const repoRoot = resolve(workspace, copy.repoRoot);
  if (existsOnDisk(copy.path)) {
    try {
      validateWorktreeRemovalTarget({ candidatePath: copy.path, expectedRoots: [folder], mainRepoRoots: [repoRoot] });
    } catch (error) {
      throw new TaskFolderError(`${copy.name}: ${errorMessage(error)}`);
    }
    const unlinked = unlinkNodeModules(repoRoot, copy.path);
    if (unlinked.removed > 0) progress.started = true;
    if (unlinked.remaining.length > 0) {
      throw new TaskFolderError(`${copy.name}: node_modules links could not be removed: ${unlinked.remaining.join(', ')}`);
    }
  }
  const listed = listWorktrees(repoRoot);
  if (listed === null) throw new TaskFolderError(`${copy.name}: git could not list the worktrees of this repository`);
  if (listed.some((item) => samePath(item.path, copy.path))) {
    const lost = reflogWarning(copy.name, repoRoot, copy.path);
    if (lost !== null) out.warnings.push(lost);
    // No time limit: removing a copy with installed packages can take longer than the limit of the other git calls.
    progress.started = true;
    const run = runGit(repoRoot, ['worktree', 'remove', copy.path], { timeout: 0 });
    if (!run.ok) failedRemoval(copy, repoRoot, run.stderr);
  }
  if (copy.branch !== null) {
    progress.started = true;
    const note = deleteBranch(repoRoot, copy.name, copy.branch, copy.baseCommit);
    if (note !== null) out.notes.push(note);
  }
}

/**
 * `git worktree remove` failed. Stops with git's reason while git still lists the copy. git can drop the registration and
 * leave the directory when it stops partway through it; the directory is then left as it is, since it may hold work
 * written after the checks. The marker keeps the copy, so the next run reports the directory until it is deleted.
 */
function failedRemoval(copy: TaskCopy, repoRoot: string, stderr: string): void {
  const listed = listWorktrees(repoRoot);
  if (listed === null || listed.some((item) => samePath(item.path, copy.path))) {
    throw new TaskFolderError(`${copy.name}: git worktree remove failed: ${stderr}`);
  }
  if (existsOnDisk(copy.path)) {
    throw new TaskFolderError(
      `${copy.name}: git removed the copy but its directory stays: ${copy.path}. Delete it by hand, then run this command again.`,
    );
  }
}

/** Removes the marker's own entries of the folder, then the folder when it is empty. */
function removeFolderContents(folder: string): void {
  rmSync(join(folder, OMC_DIR), { recursive: true, force: true });
  const settings = join(folder, CLAUDE_DIR, LOCAL_SETTINGS);
  if (existsOnDisk(settings)) unlinkSync(settings);
  const claude = join(folder, CLAUDE_DIR);
  if (isDirectory(claude) && readdirSync(claude).length === 0) rmdirSync(claude);
  const marker = join(folder, WORKSPACE_MARKER);
  if (existsOnDisk(marker)) unlinkSync(marker);
  try {
    rmdirSync(folder);
  } catch (error) {
    throw new TaskFolderError(
      `The task folder could not be removed and no longer has its marker; delete the rest by hand: ${folder} (${errorMessage(error)})`,
    );
  }
}

/**
 * Removes a task folder and its copies. Every check runs before the first copy is touched: one blocker removes nothing
 * and returns the reasons. The checks run again before each later copy, so work that appears during an earlier removal
 * stops the rest. Copies are removed one by one; the marker drops each copy after it is gone. A copy whose removal fails,
 * or whose marker cannot be written after it is gone, stops the run too: the error comes back as the blocker, with the
 * notes and warnings collected so far.
 */
export function removeTaskFolder(options: TaskFolderRemoveOptions): TaskFolderRemoveResult {
  const cwd = resolve(options.cwd);
  const folder = findTaskFolder(options.target, cwd);
  if (within(folder, cwd)) {
    throw new TaskFolderError('You are inside this folder. Run the command from another directory.');
  }
  const task = readTask(folder);
  if (task === null) throw notTaskFolder(folder);
  const marker = readWorkspaceMarkerConfig(folder);
  const out: Notices = { notes: [], warnings: [] };

  const blockers = blockersOf(folder, task, out.warnings);
  if (blockers.length > 0) {
    return { folder, removed: false, blockers, copiesRemoved: 0, removalStarted: false, notes: out.notes, warnings: out.warnings };
  }

  const progress = { started: false };
  let remaining = task.copies;
  for (const [index, copy] of task.copies.entries()) {
    if (index > 0) {
      const late = blockersOf(folder, { ...task, copies: remaining }, out.warnings);
      if (late.length > 0) {
        return {
          folder,
          removed: false,
          blockers: late,
          copiesRemoved: task.copies.length - remaining.length,
          removalStarted: progress.started,
          notes: out.notes,
          warnings: out.warnings,
        };
      }
    }
    try {
      removeCopy(folder, task.workspaceRoot, copy, out, progress);
    } catch (error) {
      if (!(error instanceof TaskFolderError)) throw error;
      return {
        folder,
        removed: false,
        blockers: [error.message],
        copiesRemoved: task.copies.length - remaining.length,
        removalStarted: progress.started,
        notes: out.notes,
        warnings: out.warnings,
      };
    }
    progress.started = true;
    remaining = remaining.filter((other) => other !== copy);
    try {
      writeTaskMarker(folder, { ...marker, task: { ...task, copies: remaining } });
    } catch (error) {
      return {
        folder,
        removed: false,
        blockers: [`${copy.name}: the copy is removed, but the task marker could not be written: ${errorMessage(error)}`],
        copiesRemoved: task.copies.length - remaining.length,
        removalStarted: progress.started,
        notes: out.notes,
        warnings: out.warnings,
      };
    }
  }

  const leftovers = contentRows(folder, [OMC_DIR, WORKSPACE_MARKER]);
  if (leftovers.length > 0) {
    return {
      folder,
      removed: false,
      blockers: leftovers,
      copiesRemoved: task.copies.length,
      removalStarted: progress.started,
      notes: out.notes,
      warnings: out.warnings,
    };
  }
  removeFolderContents(folder);
  return {
    folder,
    removed: true,
    blockers: [],
    copiesRemoved: task.copies.length,
    removalStarted: progress.started,
    notes: out.notes,
    warnings: out.warnings,
  };
}
