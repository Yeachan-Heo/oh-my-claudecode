/**
 * Worktree report: a read-only verdict on each extra git worktree ("copy") of the repositories it finds.
 *
 * Nothing is removed, pruned, fetched or written. Each copy gets the first matching rule of `decideCopy`; the fixed
 * order keeps the reason stable. The report only prints commands for the user to run.
 */

import { spawnSync } from 'node:child_process';
import { type Dirent, existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { localOnlyFiles } from '../../lib/local-only-files.js';
import { processCwds } from '../../lib/process-cwd.js';
import { getOmcRoot, getProjectOmcDir } from '../../lib/worktree-paths.js';

export type WorktreeVerdict = 'keep' | 'removable';

export type WorktreeReason =
  | 'locked' | 'current' | 'in_use' | 'team_active' | 'contains_worktree'
  | 'unreadable' | 'operation_in_progress' | 'dirty' | 'submodules' | 'no_base'
  | 'only_copy_commits' | 'not_merged' | 'recent' | 'local_files'
  | 'missing' | 'merged';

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
const OPERATION_FILES = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'];
const BASE_CANDIDATES = ['refs/remotes/origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
const ORIGIN_HEAD = 'refs/remotes/origin/HEAD';
/** Newest base commits, after the fork point, that a copy's patches are compared with. */
const BASE_COMMIT_LIMIT = 300;
/** `git log -p` arguments for patch ids: no ext diff, no textconv, no rename pairing, so each file is one diff. */
const LOG_PATCH_ARGS: readonly string[] = [
  'log', '-p', '--no-merges', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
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

/** Names of the child directories, without symlinks, dot directories and node_modules. */
function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((child: Dirent) => child.isDirectory() && child.name !== 'node_modules' && !child.name.startsWith('.'))
      .map((child) => child.name);
  } catch {
    return [];
  }
}

/** Repositories (directories holding `.git`) at most `maxDepth` levels below `root`. Symlinks are not followed. */
function findRepos(root: string, maxDepth: number): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (existsSync(join(dir, '.git'))) found.push(dir);
    if (depth >= maxDepth) return;
    for (const name of listDirs(dir)) visit(join(dir, name), depth + 1);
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
    for (const name of listDirs(cwd)) {
      if (existsSync(join(cwd, name, '.git'))) points.push(join(cwd, name));
    }
  }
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
  omcRoot: string;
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
    omcRoot: getOmcRoot(main),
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

function quote(value: string): string {
  if (process.platform === 'win32') return `"${value}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function removeCommand(main: string, path: string): string {
  return `git -C ${quote(main)} worktree remove ${quote(path)}`;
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
  return process.platform === 'win32' ? `cmd /c rmdir "${link}"` : `rm ${quote(link)}`;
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

/** Verdict of one copy; the first matching rule wins. */
function decideCopy(copy: ListedWorktree, repo: RepoInfo, shared: Shared, state: CopyState): Decision {
  if (copy.locked !== undefined) {
    return keep('locked', copy.locked === '' ? 'locked without a reason' : `locked: ${copy.locked}`);
  }
  if (!existsSync(copy.path)) return decideMissing(copy, repo);
  if (within(copy.path, shared.cwd)) return keep('current', 'the current directory is inside this copy');
  if (shared.processCwds.some((cwd) => within(copy.path, cwd))) {
    return keep('in_use', 'a running process works in this copy');
  }
  const team = teamOwner(copy.path, repo.omcRoot);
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

/** A copy under `<omc>/team/<team>/worktrees/` that belongs to a team whose state still exists. */
function teamOwner(path: string, omcRoot: string): TeamOwner | null {
  const rel = relative(realOrResolve(join(omcRoot, 'team')), realOrResolve(path));
  const parts = rel.split(sep);
  if (parts[0] === '..' || isAbsolute(rel) || parts.length < 3 || parts[1] !== 'worktrees') return null;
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

function existsOnDisk(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Paths whose changes `git status` does not show: skip-worktree (tag `S`, or `s` with assume-unchanged) and
 * assume-unchanged (a lowercase tag). A skip-worktree path that is not on disk is a sparse-checkout gap, not a change.
 * Null when git cannot list the index.
 */
function hiddenChanges(copy: string): string[] | null {
  const run = git(copy, ['ls-files', '-v', '-z'], undefined, LOG_BUFFER_BYTES);
  if (!run.ok) return null;
  const hidden: string[] = [];
  for (const record of run.stdout.split('\0')) {
    // Each record is `<tag> <path>`; the path is not quoted with -z.
    const tag = record.charAt(0);
    const path = record.slice(2);
    const skipWorktree = tag === 'S' || tag === 's';
    if (!skipWorktree && !/^[a-z]$/.test(tag)) continue;
    if (skipWorktree && !existsOnDisk(join(copy, path))) continue;
    hidden.push(path);
  }
  return hidden;
}

/** Rules 7 to 15 for a copy whose directory exists. */
function decideCheckout(copy: ListedWorktree, repo: RepoInfo, shared: Shared, state: CopyState): Decision {
  const status = git(copy.path, ['status', '--porcelain=v1', '-z', '--ignored=traditional', '--untracked-files=normal']);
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

  const hidden = hiddenChanges(copy.path);
  if (hidden === null) return keep('unreadable', 'git ls-files failed; check this copy by hand');
  if (hidden.length > 0) {
    const shown = hidden.slice(0, LIST_LIMIT).join(', ');
    const noun = hidden.length === 1 ? 'file' : 'files';
    return keep(
      'dirty',
      `${hidden.length} ${noun} marked skip-worktree or assume-unchanged, which git status does not show: ${shown}${hidden.length > LIST_LIMIT ? ', and more' : ''}`,
    );
  }

  const submodules = git(copy.path, ['submodule', 'status']);
  if (!submodules.ok) return keep('unreadable', 'git submodule status failed; check this copy by hand');
  if (submodules.stdout.split('\n').some((line) => line !== '' && !line.startsWith('-'))) {
    return keep('submodules', 'submodules are checked out in this copy');
  }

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

function toEntry(repo: RepoInfo, copy: ListedWorktree, decision: Decision, state: CopyState): WorktreeReportEntry {
  return {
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
  const repos = collectRepos(startingPoints(options, cwd), options, skipped);
  const processes = processCwds();
  const shared: Shared = {
    cwd,
    now: Date.now(),
    idleDays: options.idleDays ?? DEFAULT_IDLE_DAYS,
    processCwds: processes.cwds,
    copyPaths: repos.flatMap((repo) => repo.copies.map((copy) => copy.path)),
  };

  const entries = repos.flatMap((repo) =>
    repo.copies.map((copy) => {
      const state: CopyState = { lastUsed: null };
      return toEntry(repo, copy, decideCopy(copy, repo, shared, state), state);
    }),
  );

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
    repos: repos.map((repo) => ({ repo: repo.main, base: repo.base?.name ?? null })),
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
    for (const entry of removable) for (const command of entry.commands) lines.push(`  ${command}`);
  }
  return lines.join('\n');
}
