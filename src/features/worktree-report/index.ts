/**
 * Worktree report: a read-only verdict on each extra git worktree ("copy") of the repositories it finds.
 *
 * Nothing is removed, pruned, fetched or written. Each copy gets the first matching rule of `decideCopy`; the fixed
 * order keeps the reason stable. The report only prints commands for the user to run.
 */

import { spawnSync } from 'node:child_process';
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { hiddenChanges, localOnlyFiles, omcLocalEntries } from '../../lib/local-only-files.js';
import { processCwds } from '../../lib/process-cwd.js';
import { shellQuote, submoduleBlocker } from '../../lib/worktree-cleanup-safety.js';
import { strayFolderEntries } from '../../lib/workspace-copies.js';
import {
  findWorkspaceRoot,
  getOmcRoot,
  getProjectOmcDir,
  OmcPaths,
  readWorkspaceMarkerConfig,
  WORKSPACE_MARKER,
} from '../../lib/worktree-paths.js';

export type WorktreeVerdict = 'keep' | 'removable';

export type WorktreeReason =
  | 'locked' | 'current' | 'in_use' | 'team_active' | 'contains_worktree'
  | 'unreadable' | 'operation_in_progress' | 'dirty' | 'submodules' | 'no_base'
  | 'only_copy_commits' | 'not_merged' | 'merge_unchecked' | 'recent' | 'local_files'
  | 'missing' | 'merged' | 'grouped';

export interface WorktreeReportEntry {
  repo: string;
  path: string;
  branch: string | null;
  head: string;
  verdict: WorktreeVerdict;
  reason: WorktreeReason;
  detail: string;
  lastUsedAt: string | null;
  sizeBytes: number | null;
  commands: string[];
  /** The task folder or team worker folder that holds this copy; set only for copies in one of them. */
  groupFolder?: string;
}

export interface WorktreeReport {
  schemaVersion: 1;
  entries: WorktreeReportEntry[];
  skipped: Array<{ path: string; error: string }>;
  processCheck: 'done' | 'unavailable';
}

/** Heading data of one repository for the text output; not part of the JSON report. */
export interface WorktreeReportRepo {
  repo: string;
  base: string | null;
}

export interface WorktreeReportResult {
  report: WorktreeReport;
  repos: WorktreeReportRepo[];
}

export interface WorktreeReportOptions {
  /** Repositories to check; when given, only these are checked. */
  repos?: readonly string[];
  /** Directory searched up to 4 levels deep for repositories, in addition to the usual starting points. */
  scan?: string;
  /** Branch to compare copies with; default: the first existing of origin/HEAD, origin/main, origin/master, main, master. */
  base?: string;
  /** Copies used within this many days are kept; 0 turns this rule off. Default 7. */
  idleDays?: number;
  /** Directory the report starts from; default: process.cwd(). */
  cwd?: string;
}

/** A usage error: a bad option value or a path that is not a directory. The CLI exits with code 2. */
export class WorktreeReportError extends Error {}

const GIT_TIMEOUT_MS = 15_000;
const LOG_BUFFER_BYTES = 256 * 1024 * 1024;
const SIZE_BUDGET_MS = 10_000;
const DAY_MS = 86_400_000;
const LIST_LIMIT = 5;
const DEFAULT_IDLE_DAYS = 7;
const SCAN_DEPTH = 4;
const COPIES_ROOT_DEPTH = 3;
const COPIES_ROOT_PATH = ['Workspace', 'omc-worktrees'];
const MISSING_DETAIL = 'directory is missing; keep it if it is on a disk that is not mounted';
const PROCESS_WARNING = 'Running processes could not be checked. Close agents working in a copy before you remove it.';
const OPERATION_FILES = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'sequencer'];
const BASE_CANDIDATES = ['refs/remotes/origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
const ORIGIN_HEAD = 'refs/remotes/origin/HEAD';
/** Newest base commits, after the fork point, that a copy's patches are compared with. */
const BASE_COMMIT_LIMIT = 300;
/**
 * `git log -p` arguments for patch ids: no ext diff, no textconv, no rename pairing, so each file is one diff.
 * The medium format with full commit ids keeps the `commit` lines that patch ids are matched by, whatever `log.*` config says.
 */
const LOG_PATCH_ARGS: readonly string[] = [
  'log', '-p', '--no-merges', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--pretty=medium',
  '--no-abbrev-commit',
];

interface GitRun<Stdout extends string | Buffer> {
  ok: boolean;
  status: number | null;
  stdout: Stdout;
  stderr: string;
  timedOut: boolean;
}

/** One git call with its stdout as bytes: read-only flags, a 15 s limit, no console window on Windows. */
function gitRun(dir: string, args: readonly string[], input?: string | Buffer, maxBuffer = 16 * 1024 * 1024): GitRun<Buffer> {
  const run = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', dir, ...args], {
    input,
    maxBuffer,
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  return {
    ok: run.status === 0 && !run.error,
    status: run.status,
    stdout: run.stdout ?? Buffer.alloc(0),
    stderr: (run.stderr ?? Buffer.alloc(0)).toString('utf8'),
    timedOut: (run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
  };
}

/** A git call whose stdout is decoded as UTF-8 text. */
function git(dir: string, args: readonly string[], input?: string, maxBuffer?: number): GitRun<string> {
  const run = gitRun(dir, args, input, maxBuffer);
  return { ...run, stdout: run.stdout.toString('utf8') };
}

interface ListedWorktree {
  path: string;
  head: string;
  branch: string | null;
  /** Set when git reports the copy as locked; the text is the reason, possibly empty. */
  locked?: string;
  bare: boolean;
}

/** Parses `git worktree list --porcelain`; the first block is the main worktree. */
function parseWorktreeList(text: string): ListedWorktree[] {
  const listed: ListedWorktree[] = [];
  let current: ListedWorktree | null = null;
  for (const line of text.split('\n')) {
    if (line === '') {
      current = null;
    } else if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), head: '', branch: null, bare: false };
      listed.push(current);
    } else if (current !== null) {
      if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length);
      else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      else if (line === 'bare') current.bare = true;
      else if (line === 'locked' || line.startsWith('locked ')) current.locked = line.slice('locked'.length).trim();
    }
  }
  return listed;
}

interface StatusEntry {
  code: string;
  path: string;
}

/** Parses `git status --porcelain=v1 -z`; a rename or copy is followed by its origin path as a field of its own. */
function parseStatus(output: string): StatusEntry[] {
  const fields = output.split('\0');
  const entries: StatusEntry[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    entries.push({ code, path: field.slice(3) });
    if (code[0] === 'R' || code[0] === 'C') index++;
  }
  return entries;
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0] ?? '';
}

function realOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** True when `child` is `parent` or lies under it, compared by real location. */
function within(parent: string, child: string): boolean {
  const rel = relative(realOrResolve(parent), realOrResolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Names of the child directories, without symlinks and node_modules; dot directories only when `dotDirs` is set. */
function listDirs(dir: string, { dotDirs = false }: { dotDirs?: boolean } = {}): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((child: Dirent) => child.isDirectory() && child.name !== 'node_modules')
      .filter((child) => dotDirs || !child.name.startsWith('.'))
      .map((child) => child.name);
  } catch {
    return [];
  }
}

/**
 * Repositories (directories holding `.git`) at most `maxDepth` levels below `root`. Symlinks are not followed. A dot directory is
 * checked for `.git` but not searched, so hidden folders such as `.omc` or `.cache` are not walked.
 */
function findRepos(root: string, maxDepth: number): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (existsSync(join(dir, '.git'))) found.push(dir);
    if (depth >= maxDepth) return;
    for (const name of listDirs(dir, { dotDirs: true })) {
      const child = join(dir, name);
      if (!name.startsWith('.')) visit(child, depth + 1);
      else if (existsSync(join(child, '.git'))) found.push(child);
    }
  };
  visit(root, 0);
  return found;
}

function startingPoints(options: WorktreeReportOptions, cwd: string): string[] {
  if (options.repos !== undefined && options.repos.length > 0) {
    return options.repos.map((repo) => {
      const path = resolve(cwd, repo);
      if (!isDirectory(path)) throw new WorktreeReportError(`--repo ${repo} is not a directory`);
      return path;
    });
  }
  const points: string[] = [];
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (top.ok && top.stdout.trim() !== '') {
    points.push(top.stdout.trim());
  } else {
    for (const name of listDirs(cwd, { dotDirs: true })) {
      if (existsSync(join(cwd, name, '.git'))) points.push(join(cwd, name));
    }
  }
  // The workspace marker above cwd names the repositories whose task folders and team copies the report must see, even when cwd
  // is only one of them.
  const workspace = findWorkspaceRoot(cwd);
  if (workspace !== null) points.push(...findRepos(workspace, SCAN_DEPTH));
  points.push(...findRepos(join(homedir(), ...COPIES_ROOT_PATH), COPIES_ROOT_DEPTH));
  if (options.scan !== undefined) {
    const dir = resolve(cwd, options.scan);
    if (!isDirectory(dir)) throw new WorktreeReportError(`--scan ${options.scan} is not a directory`);
    points.push(...findRepos(dir, SCAN_DEPTH));
  }
  return points;
}

interface BaseRef {
  name: string;
  sha: string;
}

function commitOf(repo: string, ref: string): string | null {
  const run = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = run.stdout.trim();
  return run.ok && sha !== '' ? sha : null;
}

/** The branch copies are compared with: `--base` when given, else the first candidate that resolves. */
function resolveBase(main: string, explicit: string | undefined): BaseRef | null {
  if (explicit !== undefined) {
    const sha = commitOf(main, explicit);
    return sha === null ? null : { name: explicit, sha };
  }
  for (const candidate of BASE_CANDIDATES) {
    const sha = commitOf(main, candidate);
    if (sha === null) continue;
    if (candidate !== ORIGIN_HEAD) return { name: candidate, sha };
    const target = git(main, ['symbolic-ref', '--quiet', '--short', ORIGIN_HEAD]);
    const name = target.ok && target.stdout.trim() !== '' ? target.stdout.trim() : 'origin/HEAD';
    return { name, sha };
  }
  return null;
}

interface SkippedRepo {
  path: string;
  error: string;
}

interface RepoInfo {
  main: string;
  copies: ListedWorktree[];
  base: BaseRef | null;
  /** Candidate OMC roots for this repository's copies; see `omcRootCandidates`. */
  omcRoots: string[];
}

/**
 * The OMC roots a team's copies of `main` may sit under: the repository's own root, the root of its workspace marker, and
 * the home directory's root. A team started from a directory that is neither in git nor under a workspace marker keeps its
 * state under the home directory's root. When home is the filesystem root it is no candidate: it has no safe state root.
 * Its notices are not reported, since the report has no use for them.
 */
function omcRootCandidates(main: string): string[] {
  const roots = [getOmcRoot(main)];
  const workspace = findWorkspaceRoot(main);
  if (workspace !== null) roots.push(getOmcRoot(workspace));
  const home = resolve(homedir());
  if (dirname(home) !== home) roots.push(getOmcRoot(home, process.env, () => undefined));
  return [...new Set(roots)];
}

/** The candidate root whose team folders hold `path`; the first candidate when none does. */
function omcRootOf(repo: RepoInfo, path: string): string {
  return repo.omcRoots.find((root) => teamParts(path, root) !== null) ?? repo.omcRoots[0];
}

/** Groups the starting points by their main worktree; a starting point that is not a repository is skipped. */
function collectRepos(points: readonly string[], options: WorktreeReportOptions, skipped: SkippedRepo[]): RepoInfo[] {
  const byMain = new Map<string, { main: string; copies: ListedWorktree[] }>();
  for (const point of points) {
    const listing = git(point, ['worktree', 'list', '--porcelain']);
    if (!listing.ok) {
      const error = listing.timedOut ? 'git worktree list did not finish within 15 s' : firstLine(listing.stderr) || 'git worktree list failed';
      skipped.push({ path: point, error });
      continue;
    }
    const [main, ...copies] = parseWorktreeList(listing.stdout);
    if (main === undefined || main.bare) {
      skipped.push({ path: point, error: 'no working copy: bare repository or not a repository' });
      continue;
    }
    const key = realOrResolve(main.path);
    if (!byMain.has(key)) byMain.set(key, { main: main.path, copies });
  }
  return [...byMain.values()].map(({ main, copies }) => ({
    main,
    copies,
    base: resolveBase(main, options.base),
    omcRoots: omcRootCandidates(main),
  }));
}

interface Decision {
  verdict: WorktreeVerdict;
  reason: WorktreeReason;
  detail: string;
  commands: string[];
}

interface Shared {
  cwd: string;
  now: number;
  idleDays: number;
  /** Working directories of other processes that could be read; may be incomplete (see `processCheck`). */
  processCwds: readonly string[];
  /** Paths of every extra copy known from `git worktree list`, across all checked repositories. */
  copyPaths: readonly string[];
}

interface CopyState {
  /** Latest use of the copy: its HEAD log or index file, whichever is newer. */
  lastUsed: number | null;
}

function removeCommand(main: string, path: string): string {
  return `git -C ${shellQuote(main)} worktree remove ${shellQuote(path)}`;
}

/** True when the copy's node_modules is a symbolic link to the main repository's node_modules. */
function sharesNodeModules(copy: string, main: string): boolean {
  try {
    if (!lstatSync(join(copy, 'node_modules')).isSymbolicLink()) return false;
    return realpathSync(join(copy, 'node_modules')) === realpathSync(join(main, 'node_modules'));
  } catch {
    return false;
  }
}

/** Removes the shared link only: the packages stay in the main repository. */
function unlinkCommand(copy: string): string {
  const link = join(copy, 'node_modules');
  return process.platform === 'win32' ? `cmd /c rmdir "${link}"` : `rm ${shellQuote(link)}`;
}

function ageText(time: number, now: number): string {
  const days = Math.floor((now - time) / DAY_MS);
  if (days <= 0) return 'today';
  return days === 1 ? '1 day ago' : `${days} days ago`;
}

/** Latest mtime of the copy's HEAD log and index, or null when neither exists. */
function lastUsedMs(gitDir: string): number | null {
  let latest: number | null = null;
  for (const name of ['logs/HEAD', 'index']) {
    try {
      const time = statSync(join(gitDir, name)).mtimeMs;
      latest = latest === null ? time : Math.max(latest, time);
    } catch {
      // Absent file: no evidence of use from it.
    }
  }
  return latest;
}

function keep(reason: WorktreeReason, detail: string, commands: string[] = []): Decision {
  return { verdict: 'keep', reason, detail, commands };
}

/** A copy of a group folder, with both paths resolved; the marker lists it for a task folder, the directory for a worker folder. */
interface TaskCopyRef {
  path: string;
  repoRoot: string;
}

/**
 * A folder whose copies are judged together: a task folder, whose `.omc-workspace` marker lists its copies, or a team
 * worker folder (`kind: 'worker'`), whose copies are the subdirectories that hold a `.git` entry.
 */
interface TaskFolder {
  kind: 'task' | 'worker';
  folder: string;
  copies: TaskCopyRef[];
}

/** The group of a folder: null when it holds none, 'unreadable' when its task marker or team record is damaged. */
type TaskState = TaskFolder | 'unreadable' | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The copies of a task marker, with their paths resolved; null when the task is malformed. */
function taskCopyRefs(task: unknown): TaskCopyRef[] | null {
  if (!isRecord(task)) return null;
  const { workspaceRoot, copies } = task;
  if (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot) || !Array.isArray(copies)) return null;
  const refs: TaskCopyRef[] = [];
  for (const copy of copies) {
    if (!isRecord(copy) || typeof copy.path !== 'string' || !isAbsolute(copy.path)) return null;
    if (typeof copy.repoRoot !== 'string') return null;
    refs.push({ path: resolve(copy.path), repoRoot: resolve(workspaceRoot, copy.repoRoot) });
  }
  return refs;
}

/** The task of `folder`, read from its `.omc-workspace` marker. A marker that exists but does not parse is 'unreadable'. */
function readTaskFolder(folder: string): TaskState {
  const marker = join(folder, WORKSPACE_MARKER);
  if (!existsSync(marker)) return null;
  let raw: string;
  try {
    // A FIFO or device would block the read, so only a regular file is read.
    if (!statSync(marker).isFile()) return 'unreadable';
    raw = readFileSync(marker, 'utf8');
  } catch {
    return 'unreadable';
  }
  if (raw.trim() === '') return null;
  try {
    JSON.parse(raw);
  } catch {
    return 'unreadable';
  }
  const task: unknown = readWorkspaceMarkerConfig(folder).task;
  if (task === undefined || task === null) return null;
  const copies = taskCopyRefs(task);
  return copies === null ? 'unreadable' : { kind: 'task', folder, copies };
}

/** A team worker folder: `<omc>/team/<team>/worktrees/<worker>`, with the team that owns it. */
interface WorkerFolder {
  folder: string;
  team: string;
}

/**
 * The worker folder of a copy at `<omc>/team/<team>/worktrees/<worker>/<copy>`, counted as `teamOwner` counts it. Null for
 * any other path, and when the worker folder has a `.git` entry itself: then it is a single copy.
 */
function workerFolderOf(path: string, omcRoot: string): WorkerFolder | null {
  const parts = teamParts(path, omcRoot);
  if (parts === null || parts.length !== 4) return null;
  const folder = dirname(path);
  if (existsSync(join(folder, '.git'))) return null;
  return { folder, team: parts[0] };
}

/**
 * The copies of a team worker folder: its subdirectories with a `.git` entry, each a copy of one repository. The team
 * record (`worktrees.json`) is only checked: when it exists but does not parse, the folder is 'unreadable'.
 */
function readWorkerFolder(folder: string, team: string, omcRoot: string): TaskState {
  const record = join(omcRoot, 'state', 'team', team, 'worktrees.json');
  if (existsSync(record)) {
    try {
      // A FIFO or device would block the read, so only a regular file is read.
      if (!statSync(record).isFile()) return 'unreadable';
      JSON.parse(readFileSync(record, 'utf8'));
    } catch {
      return 'unreadable';
    }
  }
  const copies = listDirs(folder, { dotDirs: true })
    .map((name) => resolve(folder, name))
    .filter((path) => existsSync(join(path, '.git')))
    .map((path) => ({ path, repoRoot: path }));
  return { kind: 'worker', folder, copies };
}

function cachedState(cache: Map<string, TaskState>, key: string, read: () => TaskState): TaskState {
  let state = cache.get(key);
  if (state === undefined) {
    state = read();
    cache.set(key, state);
  }
  return state;
}

/**
 * The group of the copy at `path`. A copy under a team worker folder belongs to that folder's group, listed by its
 * directory or not. Any other copy belongs to its folder's task when the folder's marker lists this copy, else to none.
 */
function taskOfCopy(path: string, omcRoot: string, tasks: Map<string, TaskState>): TaskState {
  const worker = workerFolderOf(path, omcRoot);
  if (worker !== null) {
    return cachedState(tasks, `worker:${worker.folder}`, () => readWorkerFolder(worker.folder, worker.team, omcRoot));
  }
  const folder = dirname(path);
  const state = cachedState(tasks, `task:${folder}`, () => readTaskFolder(folder));
  if (state === null || state === 'unreadable') return state;
  return state.copies.some((ref) => realOrResolve(ref.path) === realOrResolve(path)) ? state : null;
}

/** Files of a task folder that `omc worktree remove` would not delete: in `.omc` or directly in the folder. */
function folderBlocker(task: TaskFolder): { reason: WorktreeReason; detail: string } | null {
  let rows: string[];
  try {
    rows = [
      ...omcLocalEntries(join(task.folder, OmcPaths.ROOT)),
      ...strayFolderEntries(task.folder, [...task.copies.map((copy) => basename(copy.path)), OmcPaths.ROOT, WORKSPACE_MARKER]),
    ];
  } catch {
    return { reason: 'unreadable', detail: 'task folder could not be listed; check it by hand' };
  }
  if (rows.length === 0) return null;
  const more = rows.length > LIST_LIMIT ? ', and more' : '';
  return { reason: 'grouped', detail: `task folder: ${rows.slice(0, LIST_LIMIT).join(', ')}${more} exists only here` };
}

/**
 * Why the removable copies of a group folder stay: another copy must stay, a copy on disk could not be checked (its
 * repository cannot be read, or git does not list it), or a task folder holds files that removing it would lose.
 */
function groupBlocker(
  task: TaskFolder,
  members: CopyRecord[],
  unreadableRoots: ReadonlySet<string>,
): { reason: WorktreeReason; detail: string } | null {
  const kept = members.find((member) => member.decision.verdict === 'keep');
  if (kept !== undefined) {
    return { reason: 'grouped', detail: `another copy in this folder must stay: ${basename(kept.copy.path)}` };
  }
  const unseen = task.copies.find(
    (ref) =>
      (unreadableRoots.has(ref.repoRoot) || existsSync(ref.path)) &&
      !members.some((member) => realOrResolve(member.copy.path) === realOrResolve(ref.path)),
  );
  if (unseen !== undefined) {
    return { reason: 'grouped', detail: `another copy in this folder could not be checked: ${basename(unseen.path)}` };
  }
  // A worker folder has no shared removal command, and each copy keeps its own git command: its own files do not count.
  return task.kind === 'worker' ? null : folderBlocker(task);
}

/** The command that removes a task folder with all its copies; it runs every check itself. */
function removeTaskCommand(folder: string): string {
  return `omc worktree remove ${shellQuote(folder)}`;
}

/**
 * Groups the copies of each task folder and team worker folder. One copy that must stay keeps the removable ones, and so
 * does a folder holding files that removing it would lose. When every copy of a task folder can go, one command removes
 * the folder for all of them; a worker folder keeps the git command of each copy.
 */
function groupTaskFolders(records: CopyRecord[], unreadableRoots: ReadonlySet<string>): void {
  const groups = new Map<string, { task: TaskFolder; members: CopyRecord[] }>();
  for (const record of records) {
    if (record.task === null || record.task === 'unreadable') continue;
    const group = groups.get(record.task.folder);
    if (group === undefined) groups.set(record.task.folder, { task: record.task, members: [record] });
    else group.members.push(record);
  }
  for (const { task, members } of groups.values()) {
    const blocker = groupBlocker(task, members, unreadableRoots);
    if (blocker !== null) {
      for (const member of members) {
        if (member.decision.verdict === 'removable') member.decision = keep(blocker.reason, blocker.detail);
      }
    } else if (task.kind === 'task' && members.every((member) => member.decision.verdict === 'removable')) {
      const command = removeTaskCommand(task.folder);
      for (const member of members) member.decision = { ...member.decision, commands: [command] };
    }
  }
}

/** Verdict of one copy; the first matching rule wins. `task` is the task folder that holds it, if any. */
function decideCopy(copy: ListedWorktree, repo: RepoInfo, shared: Shared, state: CopyState, task: TaskState): Decision {
  if (copy.locked !== undefined) {
    return keep('locked', copy.locked === '' ? 'locked without a reason' : `locked: ${copy.locked}`);
  }
  if (task === 'unreadable') {
    return keep('unreadable', 'the task marker or team record of this folder cannot be read; check the folder by hand');
  }
  if (!existsSync(copy.path)) return decideMissing(copy, repo);
  // A task folder or worker folder is used as one: work in it, or in any of its copies, holds all of them.
  const scope = task === null ? copy.path : task.folder;
  const where = task === null ? 'copy' : `${task.kind} folder`;
  if (within(scope, shared.cwd)) return keep('current', `the current directory is inside this ${where}`);
  if (shared.processCwds.some((cwd) => within(scope, cwd))) {
    return keep('in_use', `a running process works in this ${where}`);
  }
  const team = teamOwner(copy.path, omcRootOf(repo, copy.path));
  if (team !== null) {
    return keep(
      'team_active',
      team.hasConfig
        ? `belongs to team ${team.team}; use: omc team shutdown ${team.team}`
        : `belongs to team ${team.team}, whose config is gone; check this copy by hand`,
    );
  }
  const nested = nestedCopy(copy.path, shared.copyPaths);
  if (nested !== null) return keep('contains_worktree', `contains another copy: ${nested}`);
  return decideCheckout(copy, repo, shared, state);
}

/** A copy whose directory is gone. Removable only if its commits are reachable from a branch, tag or remote. */
function decideMissing(copy: ListedWorktree, repo: RepoInfo): Decision {
  const onlyCopy = git(repo.main, ['rev-list', '--max-count=1', copy.head, '--not', '--branches', '--tags', '--remotes']);
  if (onlyCopy.ok && onlyCopy.stdout.trim() === '') {
    return { verdict: 'removable', reason: 'missing', detail: MISSING_DETAIL, commands: [removeCommand(repo.main, copy.path)] };
  }
  return keep('only_copy_commits', MISSING_DETAIL);
}

interface TeamOwner {
  team: string;
  hasConfig: boolean;
}

/** The parts of a path under `<omc>/team/<team>/worktrees/`, or null when it lies elsewhere. */
function teamParts(path: string, omcRoot: string): string[] | null {
  const rel = relative(realOrResolve(join(omcRoot, 'team')), realOrResolve(path));
  const parts = rel.split(sep);
  if (parts[0] === '..' || isAbsolute(rel) || parts.length < 3 || parts[1] !== 'worktrees') return null;
  return parts;
}

/** A copy under `<omc>/team/<team>/worktrees/` that belongs to a team whose state still exists. */
function teamOwner(path: string, omcRoot: string): TeamOwner | null {
  const parts = teamParts(path, omcRoot);
  if (parts === null) return null;
  const team = parts[0];
  const stateDir = join(omcRoot, 'state', 'team', team);
  if (existsSync(join(stateDir, 'config.json'))) return { team, hasConfig: true };
  if (existsSync(join(stateDir, 'worktrees.json'))) return { team, hasConfig: false };
  return null;
}

/** Another copy inside this one: a registered worktree, or a team worktree with a `.git` up to two levels down. */
function nestedCopy(path: string, copyPaths: readonly string[]): string | null {
  const registered = copyPaths.find((other) => other !== path && within(path, other));
  if (registered !== undefined) return registered;
  const teams = join(getProjectOmcDir(path), 'team');
  for (const team of listDirs(teams)) {
    for (const worker of listDirs(join(teams, team, 'worktrees'))) {
      const candidate = join(teams, team, 'worktrees', worker);
      if (hasGitEntry(candidate, 2)) return candidate;
    }
  }
  return null;
}

function hasGitEntry(dir: string, depth: number): boolean {
  if (existsSync(join(dir, '.git'))) return true;
  if (depth === 0) return false;
  return listDirs(dir).some((name) => hasGitEntry(join(dir, name), depth - 1));
}

/** Rules 7 to 15 for a copy whose directory exists. */
function decideCheckout(copy: ListedWorktree, repo: RepoInfo, shared: Shared, state: CopyState): Decision {
  // Submodule changes count too, whatever diff.ignoreSubmodules or submodule.<name>.ignore say.
  const status = git(copy.path, [
    'status', '--porcelain=v1', '-z', '--ignored=traditional', '--untracked-files=normal', '--ignore-submodules=none',
  ]);
  if (!status.ok) {
    return keep('unreadable', status.timedOut ? 'git status did not finish within 15 s' : 'git status failed; check this copy by hand');
  }
  const gitDirRun = git(copy.path, ['rev-parse', '--git-dir']);
  if (!gitDirRun.ok) return keep('unreadable', 'git could not read this copy; check it by hand');
  const gitDir = resolve(copy.path, gitDirRun.stdout.trim());
  state.lastUsed = lastUsedMs(gitDir);

  const operation = OPERATION_FILES.find((name) => existsSync(join(gitDir, name)));
  if (operation !== undefined) return keep('operation_in_progress', `operation in progress: ${operation}`);

  const sharedModules = sharesNodeModules(copy.path, repo.main);
  const changes = parseStatus(status.stdout).filter((entry) => {
    if (entry.code === '!!') return false;
    return !(entry.code === '??' && sharedModules && entry.path.replace(/\/$/, '') === 'node_modules');
  });
  if (changes.length > 0) {
    return keep('dirty', `${changes.length} uncommitted or untracked ${changes.length === 1 ? 'file' : 'files'}`);
  }

  let hidden: string[];
  try {
    hidden = hiddenChanges(copy.path);
  } catch {
    return keep('unreadable', 'git ls-files failed; check this copy by hand');
  }
  if (hidden.length > 0) {
    const shown = hidden.slice(0, LIST_LIMIT).join(', ');
    const noun = hidden.length === 1 ? 'file' : 'files';
    return keep(
      'dirty',
      `${hidden.length} ${noun} marked skip-worktree or assume-unchanged, which git status does not show: ${shown}${hidden.length > LIST_LIMIT ? ', and more' : ''}`,
    );
  }

  const submodules = submoduleBlocker(copy.path);
  if (submodules !== null) return keep('submodules', submodules);

  if (repo.base === null) return keep('no_base', 'no base branch found; pass --base <ref>');
  if (!isMerged(repo.main, copy.head, repo.base.sha)) return notMerged(copy, repo.main);

  if (shared.idleDays > 0 && state.lastUsed !== null && shared.now - state.lastUsed <= shared.idleDays * DAY_MS) {
    return keep('recent', `last used ${ageText(state.lastUsed, shared.now)}`);
  }

  let local: string[];
  try {
    local = localOnlyFiles(copy.path, repo.main);
  } catch {
    return keep('unreadable', 'git could not list ignored files; check this copy by hand');
  }
  if (local.length > 0) {
    const shown = local.slice(0, LIST_LIMIT).join(', ');
    return keep('local_files', `local-only files: ${shown}${local.length > LIST_LIMIT ? ', and more' : ''}`);
  }

  const used = state.lastUsed === null ? '' : `, last used ${ageText(state.lastUsed, shared.now)}`;
  const unlink = sharedModules ? [unlinkCommand(copy.path)] : [];
  return {
    verdict: 'removable',
    reason: 'merged',
    detail: `merged into ${repo.base.name}${used}`,
    commands: [...unlink, removeCommand(repo.main, copy.path)],
  };
}

/** Rule 12: a copy whose commits are on no branch, tag or remote keeps them only in the copy. */
function notMerged(copy: ListedWorktree, main: string): Decision {
  const onlyCopy = git(main, ['rev-list', '--max-count=1', copy.head, '--not', '--branches', '--tags', '--remotes']);
  if (!onlyCopy.ok || onlyCopy.stdout.trim() !== '') {
    return keep('only_copy_commits', 'not merged; commits exist only in this copy');
  }
  // Rebased and squashed merges are matched by patch id; without `patch-id --verbatim` they are not checked, so no verdict.
  if (!patchIdsSupported(main)) {
    return keep(
      'merge_unchecked',
      'not merged by history; this git has no patch-id --verbatim, so a rebased or squashed merge cannot be checked',
    );
  }
  const detail = copy.branch === null
    ? 'not merged; commits are also on another branch or tag'
    : `not merged; commits stay on branch ${copy.branch} if you remove this copy`;
  return keep('not_merged', detail);
}

/**
 * A copy is merged when its HEAD is an ancestor of the base, its commits are on the base as the same patches, or its
 * whole change is one base commit. Patch ids count whitespace, so an indentation change is a different patch.
 */
function isMerged(main: string, head: string, base: string): boolean {
  if (git(main, ['merge-base', '--is-ancestor', head, base]).status === 0) return true;
  const mergeBase = git(main, ['merge-base', head, base]);
  if (!mergeBase.ok) return false;
  const root = mergeBase.stdout.trim();
  return rebasedMerged(main, head, base, root) || squashMerged(main, head, base, root);
}

/**
 * Every commit of the copy has a patch-equal commit among the last 300 base commits after the fork point, and the copy
 * has no merge commit. Both sides get their patch ids the same way, so no `git cherry` is needed.
 */
function rebasedMerged(main: string, head: string, base: string, root: string): boolean {
  const range = `${base}..${head}`;
  const merges = git(main, ['rev-list', '--merges', range]);
  const commits = git(main, ['rev-list', range]);
  if (!merges.ok || merges.stdout.trim() !== '' || !commits.ok) return false;
  const copyCommits = commits.stdout.split('\n').filter((line) => line !== '');
  if (copyCommits.length === 0) return false;
  const copyLog = gitRun(main, LOG_PATCH_ARGS.concat(range), undefined, LOG_BUFFER_BYTES);
  const baseLog = gitRun(
    main,
    LOG_PATCH_ARGS.concat(`--max-count=${BASE_COMMIT_LIMIT}`, `${root}..${base}`),
    undefined,
    LOG_BUFFER_BYTES,
  );
  if (!copyLog.ok || !baseLog.ok) return false;
  const idByCommit = new Map(patchIds(main, copyLog.stdout).map((patch) => [patch.commit, patch.id]));
  const baseIds = new Set(patchIds(main, baseLog.stdout).map((patch) => patch.id));
  return copyCommits.every((commit) => {
    const id = idByCommit.get(commit);
    return id !== undefined && baseIds.has(id);
  });
}

/** The copy's whole change is one commit on the base: its patch id matches a base commit that touches the same files. */
function squashMerged(main: string, head: string, base: string, root: string): boolean {
  const files = git(main, ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', root, head]);
  const diff = gitRun(main, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', root, head]);
  if (!files.ok || !diff.ok || diff.stdout.length === 0) return false;
  const paths = files.stdout.split('\0').filter((path) => path !== '');
  if (paths.length === 0) return false;
  const [own] = patchIds(main, diff.stdout);
  if (own === undefined) return false;
  const log = gitRun(
    main,
    LOG_PATCH_ARGS.concat(`--max-count=${BASE_COMMIT_LIMIT}`, `${root}..${base}`, '--', ...paths),
    undefined,
    LOG_BUFFER_BYTES,
  );
  return log.ok && patchIds(main, log.stdout).some((patch) => patch.id === own.id);
}

interface PatchId {
  id: string;
  /** The commit the patch belongs to; all zeros for a diff with no commit. */
  commit: string;
}

/** Whether this git accepts `patch-id --verbatim`. An old git rejects the flag. */
function patchIdsSupported(main: string): boolean {
  return gitRun(main, ['patch-id', '--verbatim'], '').ok;
}

/**
 * Patch ids of the patches in `bytes` (a diff or `git log -p` output), in input order. `--verbatim` keeps whitespace.
 * The bytes go to patch-id as they are. An old git rejects the flag: no ids, so nothing counts as merged.
 */
function patchIds(main: string, bytes: Buffer): PatchId[] {
  const run = gitRun(main, ['patch-id', '--verbatim'], bytes, LOG_BUFFER_BYTES);
  if (!run.ok) return [];
  const patches: PatchId[] = [];
  for (const line of run.stdout.toString('utf8').split('\n')) {
    const [id, commit] = line.split(' ');
    if (id !== undefined && id !== '' && commit !== undefined) patches.push({ id, commit });
  }
  return patches;
}

/** A copy with its verdict and task folder, before the output is cut to the chosen repositories. */
interface CopyRecord {
  repo: RepoInfo;
  copy: ListedWorktree;
  state: CopyState;
  task: TaskState;
  decision: Decision;
}

function toEntry({ repo, copy, state, task, decision }: CopyRecord): WorktreeReportEntry {
  const entry: WorktreeReportEntry = {
    repo: repo.main,
    path: copy.path,
    branch: copy.branch,
    head: copy.head,
    verdict: decision.verdict,
    reason: decision.reason,
    detail: decision.detail,
    lastUsedAt: state.lastUsed === null ? null : new Date(state.lastUsed).toISOString(),
    sizeBytes: null,
    commands: decision.commands,
  };
  if (task !== null && task !== 'unreadable') entry.groupFolder = task.folder;
  return entry;
}

/** Bytes under `root` without entering symlinks; null when the deadline passes or `root` cannot be read. */
function measure(root: string, deadline: number): number | null {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    if (Date.now() > deadline) return null;
    const dir = pending.pop() as string;
    let children: Dirent[];
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      if (dir === root) return null;
      continue;
    }
    for (const child of children) {
      const path = join(dir, child.name);
      if (child.isDirectory()) {
        pending.push(path);
        continue;
      }
      try {
        total += lstatSync(path).size;
      } catch {
        // Removed while measuring: it no longer takes space.
      }
    }
  }
  return total;
}

function formatSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${units[unit]}`;
}

/**
 * Reads the repositories and returns a verdict per extra copy. Runs git read-only (no fetch) and deletes nothing.
 * Throws WorktreeReportError for a bad option or a path that is not a directory.
 */
export function runWorktreeReport(options: WorktreeReportOptions = {}): WorktreeReportResult {
  if (options.base !== undefined && options.base.startsWith('-')) {
    throw new WorktreeReportError(`--base ${options.base} is not a ref`);
  }
  const cwd = resolve(options.cwd ?? process.cwd());
  const skipped: SkippedRepo[] = [];
  const selected = collectRepos(startingPoints(options, cwd), options, skipped);
  const selectedKeys = new Set(selected.map((repo) => realOrResolve(repo.main)));
  const tasks = new Map<string, TaskState>();

  // The other copies of a chosen copy's task folder decide its group, so their repositories are read as well. They are
  // judged but not printed. A repository that cannot be read is remembered: its copies cannot be shown as checked.
  const neededFolders = new Set<string>();
  const siblingRoots = new Set<string>();
  for (const repo of selected) {
    for (const copy of repo.copies) {
      const task = taskOfCopy(copy.path, omcRootOf(repo, copy.path), tasks);
      if (task === null || task === 'unreadable') continue;
      neededFolders.add(task.folder);
      for (const ref of task.copies) {
        if (!selectedKeys.has(realOrResolve(ref.repoRoot))) siblingRoots.add(ref.repoRoot);
      }
    }
  }
  const siblingSkipped: SkippedRepo[] = [];
  const siblings = collectRepos([...siblingRoots], options, siblingSkipped);
  const repos = [...selected, ...siblings.filter((repo) => !selectedKeys.has(realOrResolve(repo.main)))];
  const unreadableRoots = new Set(siblingSkipped.map((item) => item.path));

  const processes = processCwds();
  const shared: Shared = {
    cwd,
    now: Date.now(),
    idleDays: options.idleDays ?? DEFAULT_IDLE_DAYS,
    processCwds: processes.cwds,
    copyPaths: repos.flatMap((repo) => repo.copies.map((copy) => copy.path)),
  };

  // Verdicts are needed only for the chosen repositories' copies and the copies of the folders above. Others are not judged.
  const records: CopyRecord[] = [];
  for (const repo of repos) {
    const chosen = selectedKeys.has(realOrResolve(repo.main));
    for (const copy of repo.copies) {
      const state: CopyState = { lastUsed: null };
      const task = taskOfCopy(copy.path, omcRootOf(repo, copy.path), tasks);
      const inNeededFolder = task !== null && task !== 'unreadable' && neededFolders.has(task.folder);
      if (!chosen && !inNeededFolder) continue;
      records.push({ repo, copy, state, task, decision: decideCopy(copy, repo, shared, state, task) });
    }
  }
  groupTaskFolders(records, unreadableRoots);
  const entries = records
    .filter((record) => selectedKeys.has(realOrResolve(record.repo.main)))
    .map(toEntry);

  // Sizes: removable copies first, all under one shared time budget.
  const deadline = Date.now() + SIZE_BUDGET_MS;
  const measured = entries.filter((entry) => existsSync(entry.path));
  measured.sort((a, b) => Number(b.verdict === 'removable') - Number(a.verdict === 'removable'));
  for (const entry of measured) entry.sizeBytes = measure(entry.path, deadline);

  return {
    report: {
      schemaVersion: 1,
      entries,
      skipped,
      processCheck: processes.complete ? 'done' : 'unavailable',
    },
    repos: selected.map((repo) => ({ repo: repo.main, base: repo.base?.name ?? null })),
  };
}

function sizeText(entry: WorktreeReportEntry): string {
  if (entry.sizeBytes !== null) return formatSize(entry.sizeBytes);
  return existsSync(entry.path) ? 'size unknown' : '-';
}

/** Text report: one block per repository, a summary, then the commands for the removable copies. Deletes nothing. */
export function formatWorktreeReport({ report, repos }: WorktreeReportResult): string {
  const lines: string[] = [];
  for (const repo of repos) {
    const entries = report.entries.filter((entry) => entry.repo === repo.repo);
    if (entries.length === 0) continue;
    const compared = repo.base === null ? 'no base branch found; pass --base <ref>' : `compared with ${repo.base} as of the last fetch`;
    lines.push(`Repository ${repo.repo} (${compared})`);
    for (const entry of entries) {
      const label = entry.verdict === 'removable' ? 'REMOVABLE' : 'KEEP';
      lines.push(`  ${label.padEnd(9)}  ${entry.path}  ${sizeText(entry)}  ${entry.detail}`);
    }
  }
  if (report.processCheck === 'unavailable') lines.push(PROCESS_WARNING);
  for (const skip of report.skipped) lines.push(`Skipped ${skip.path}: ${skip.error}`);

  const removable = report.entries.filter((entry) => entry.verdict === 'removable');
  if (report.entries.length === 0) {
    lines.push('No extra worktrees found.');
  } else {
    const sized = removable.filter((entry) => entry.sizeBytes !== null);
    const total = sized.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0);
    const size = removable.length === 0
      ? ''
      : ` (${formatSize(total)}${sized.length < removable.length ? ', some sizes unknown' : ''})`;
    const kept = report.entries.length - removable.length;
    lines.push(`${removable.length} ${removable.length === 1 ? 'copy' : 'copies'} can be removed${size}, ${kept} stay. Nothing was deleted.`);
  }
  if (removable.length > 0) {
    lines.push('To remove:');
    // A task folder's one command is shared by its copies: it is printed once.
    for (const command of new Set(removable.flatMap((entry) => entry.commands))) lines.push(`  ${command}`);
  }
  return lines.join('\n');
}
