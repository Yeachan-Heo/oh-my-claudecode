// src/team/git-worktree.ts

/**
 * Git worktree manager for team worker isolation.
 *
 * Native team worktrees live at:
 *   {repoRoot}/.omc/team/{team}/worktrees/{worker}
 * Branch naming (branch mode): omc-team/{teamName}/{workerName}
 *
 * The public create/remove helpers are kept for legacy callers, but the
 * implementation is conservative: compatible clean worktrees are reused,
 * dirty team worktrees are preserved, and cleanup never force-removes dirty
 * worker changes.
 */

import { existsSync, lstatSync, realpathSync, readFileSync, readdirSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { atomicWriteJson, ensureDirWithMode, validateResolvedPath } from './fs-utils.js';
import { validateWorktreeRemovalTarget } from '../lib/worktree-cleanup-safety.js';
import { sanitizeName } from './tmux-session.js';
import { withFileLockSync } from '../lib/file-lock.js';
import { teamOmcRoot } from './state-paths.js';
import { linkNodeModules, unlinkNodeModules, type NodeModulesLinkSkip } from '../lib/node-modules-link.js';
import { omcLocalEntries } from '../lib/local-only-files.js';
import { WORKSPACE_MARKER, findWorkspaceRoot, readWorkspaceMarkerConfig } from '../lib/worktree-paths.js';
import {
  createWorkspaceCopies,
  strayFolderEntries,
  WorkspaceCopyError,
  type WorkspaceCopy,
  type WorkspaceCopyPlan,
  type WorkspaceRepo,
} from '../lib/workspace-copies.js';
import {
  preserveDirtyWorktree,
  preserveMaxBytesFromEnv,
  preserveModeFromEnv,
} from '../../scripts/lib/preserve-worktree.mjs';

export type TeamWorktreeMode = 'disabled' | 'detached' | 'named';

export interface WorktreeInfo {
  path: string;
  branch: string;
  workerName: string;
  teamName: string;
  createdAt: string;
  repoRoot?: string;
  detached?: boolean;
  created?: boolean;
  reused?: boolean;
  /** Commit the worktree started from. Absent on metadata written before this field existed. */
  baseCommit?: string;
  /** The copies of a worker folder that holds one worktree per repository of a workspace. Absent for a single worktree. */
  members?: WorkspaceCopy[];
}

export interface EnsureWorkerWorktreeOptions {
  mode?: TeamWorktreeMode;
  baseRef?: string;
  requireCleanLeader?: boolean;
  /**
   * Named mode only: the branch the worker worktree checks out. An existing branch is checked out as it is;
   * a missing one is created from baseRef. Replaces the worker branch omc-team/<team>/<worker>.
   */
  resumeBranch?: string;
  /**
   * Link the leader's installed packages into a worktree created by this call (see linkNodeModules).
   * A reused worktree is left as it is.
   */
  linkNodeModules?: boolean;
}

export interface EnsureWorkerWorktreeResult extends WorktreeInfo {
  mode: TeamWorktreeMode;
  repoRoot: string;
  detached: boolean;
  created: boolean;
  reused: boolean;
  /** Why the leader's packages were not linked, when linkNodeModules was requested and linking was skipped or failed. */
  packagesNotLinked?: NodeModulesLinkSkip;
}

export interface CleanupTeamWorktreesResult {
  removed: string[];
  preserved: Array<{ workerName: string; path: string; reason: string }>;
}

export interface TeamWorktreeCleanupSafety {
  hasEvidence: boolean;
  entries: WorktreeInfo[];
  blockers: Array<{ workerName: string; path: string; reason: string }>;
}

interface WorktreeMetadataReadIssue {
  path: string;
  message: string;
}

interface WorktreeMetadataReadResult {
  entries: WorktreeInfo[];
  issues: WorktreeMetadataReadIssue[];
}

interface WorktreeRootAgentsBackup {
  worktreePath: string;
  hadOriginal: boolean;
  originalContent?: string;
  /** Target of a symlinked AGENTS.md, recorded by the first install. Restored as a link, even when the target is missing. */
  originalLink?: string;
  /** The worker overlay alone, as passed to installWorktreeRootAgents. Reinstalls compose from it, so the block never nests. */
  overlayContent?: string;
  /** The whole file as written: the overlay block followed by the original AGENTS.md. */
  installedContent: string;
  installedAt: string;
}

export interface WorktreeRootAgentsRestoreResult {
  restored: boolean;
  reason?: string;
}

/** Get canonical native team worktree path for a worker. */
export function getWorktreePath(repoRoot: string, teamName: string, workerName: string): string {
  return join(teamOmcRoot(repoRoot), 'team', sanitizeName(teamName), 'worktrees', sanitizeName(workerName));
}

/**
 * Resolve the current branch of the repo at cwd (`git branch --show-current`).
 * Throws when cwd is not a git repo or HEAD is detached.
 */
export function resolveLeaderBranch(cwd: string): string {
  const out = execFileSync('git', ['branch', '--show-current'], {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  }).trim();
  if (!out) {
    throw new Error('a non-detached leader branch is required (git branch --show-current returned empty)');
  }
  return out;
}

/** Get branch name for a worker. */
export function getBranchName(teamName: string, workerName: string): string {
  return `omc-team/${sanitizeName(teamName)}/${sanitizeName(workerName)}`;
}

function git(repoRoot: string, args: string[], cwd = repoRoot): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe', windowsHide: true }).trim();
}

/** OMC_TEAM_STACK_BASE=1 enables stacked task bases (base_task_id). Default off. */
export function isStackBaseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_TEAM_STACK_BASE === '1';
}

function localBranchExists(repoRoot: string, branch: string): boolean {
  try {
    git(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

function originBranchExists(repoRoot: string, branch: string): boolean {
  try {
    git(repoRoot, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/** Top level of the git repository that contains cwd, or undefined outside a repository. */
function gitTopLevel(cwd: string): string | undefined {
  try {
    return git(cwd, ['rev-parse', '--show-toplevel']);
  } catch {
    return undefined;
  }
}

function assertCleanLeaderWorktree(repoRoot: string, repoName?: string): void {
  const status = git(repoRoot, ['status', '--porcelain'])
    .split('\n')
    .filter(line => line.trim() !== '' && !/^\?\? \.omc(?:\/|$)/.test(line))
    .join('\n')
    .trim();
  if (status.length > 0) {
    const where = repoName ? `${repoName}: ` : '';
    const error = new Error(`leader_worktree_dirty: ${where}commit, stash, or clean changes before enabling team worktree mode`);
    (error as Error & { code?: string }).code = 'leader_worktree_dirty';
    throw error;
  }
}

function canonicalPathForComparison(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function getRegisteredWorktreeBranch(repoRoot: string, wtPath: string): string | undefined {
  try {
    const output = git(repoRoot, ['worktree', 'list', '--porcelain']);
    const resolvedWtPath = canonicalPathForComparison(wtPath);
    let currentMatches = false;
    for (const line of output.split('\n')) {
      if (line.startsWith('worktree ')) {
        currentMatches = canonicalPathForComparison(line.slice('worktree '.length).trim()) === resolvedWtPath;
        continue;
      }
      if (!currentMatches) continue;
      if (line.startsWith('branch ')) return line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      if (line === 'detached') return 'HEAD';
    }
  } catch {
    // Best-effort check only.
  }
  return undefined;
}


function isRegisteredWorktreePath(repoRoot: string, wtPath: string): boolean {
  try {
    const output = git(repoRoot, ['worktree', 'list', '--porcelain']);
    const resolvedWtPath = canonicalPathForComparison(wtPath);
    return output.split('\n').some(line => (
      line.startsWith('worktree ') && canonicalPathForComparison(line.slice('worktree '.length).trim()) === resolvedWtPath
    ));
  } catch {
    return false;
  }
}


/**
 * The repository that owns the worktree at wtPath when its `.git` file names a registration other than gitRoot's.
 * Returns the owning common dir, or undefined when the path is not registered elsewhere or the registration its pointer names is gone. Fails closed: an unreadable
 * pointer or an undeterminable gitRoot counts as foreign, so the caller preserves the directory.
 */
export function foreignWorktreeRegistration(gitRoot: string, wtPath: string): string | undefined {
  const dotGit = join(wtPath, '.git');
  if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return undefined;
  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf-8'));
  if (!pointer) return dotGit;
  const gitdir = resolve(wtPath, pointer[1]);
  // A pointer to a registration that no longer exists belongs to no repository: the directory is a plain copy, not another repository's worktree.
  if (!existsSync(gitdir)) return undefined;
  const owner = basename(dirname(gitdir)) === 'worktrees' ? dirname(dirname(gitdir)) : gitdir;
  let ours: string;
  try {
    ours = resolve(gitRoot, git(gitRoot, ['rev-parse', '--git-common-dir']));
  } catch {
    return owner;
  }
  return canonicalPathForComparison(owner) === canonicalPathForComparison(ours) ? undefined : owner;
}

/**
 * Refusal reason for running host git inside the worker worktree at wtPath, or undefined when git may run there.
 * The worker controls its `.git`, so git runs there only when `.git` is a regular file whose `gitdir:` pointer names a
 * registration of repoRoot that names this file back. A missing `.git`, a directory, a symlink (including a dangling one) or a pointer to another
 * repository or to a vanished registration, to the main `.git` or to a registration that does not name this file back is refused and returns the offending path.
 */
export function untrustedWorktreeGit(repoRoot: string, wtPath: string): string | undefined {
  const dotGit = join(wtPath, '.git');
  const entry = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!entry || !entry.isFile()) return dotGit;
  let gitdir: string;
  try {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf-8'));
    if (!pointer) return dotGit;
    gitdir = resolve(wtPath, pointer[1]);
  } catch {
    return dotGit;
  }
  if (!existsSync(gitdir) || !registrationPointsBack(gitdir, dotGit)) return dotGit;
  const foreign = foreignWorktreeRegistration(repoRoot, wtPath);
  if (foreign) return foreign;
  return isRegisteredWorktreePath(repoRoot, wtPath) ? undefined : dotGit;
}

/** True when the registration at gitdir names dotGit back, the only registration that belongs to that `.git` file. */
function registrationPointsBack(gitdir: string, dotGit: string): boolean {
  try {
    const back = join(gitdir, 'gitdir');
    return existsSync(back)
      && canonicalPathForComparison(resolve(gitdir, readFileSync(back, 'utf-8').trim())) === canonicalPathForComparison(dotGit);
  } catch {
    return false;
  }
}

function isDetached(wtPath: string): boolean {
  try {
    const branch = execFileSync('git', ['branch', '--show-current'], { cwd: wtPath, encoding: 'utf-8', stdio: 'pipe', windowsHide: true }).trim();
    return branch.length === 0;
  } catch {
    return false;
  }
}

function isWorktreeDirty(wtPath: string): boolean {
  return isWorktreeDirtyExcept(wtPath).dirty;
}

function commitExists(repoRoot: string, sha: string): boolean {
  try {
    git(repoRoot, ['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

// Only non-worker branches, tags, and remotes keep a commit safe: a stash or detached HEAD is fragile, and
// any worker branch may be deleted by its own team's cleanup. The base is excluded so a worker with no
// commits stays removable when its base left every branch, as after a leader amend.
function hasCommitsOnlyOnWorkerRefs(repoRoot: string, wtPath: string, ownBranch: string, baseCommit?: string): boolean {
  const tips = [git(repoRoot, ['for-each-ref', '--format=%(objectname)', `refs/heads/${ownBranch}`])];
  if (existsSync(wtPath) && isRegisteredWorktreePath(repoRoot, wtPath)) tips.push(git(repoRoot, ['rev-parse', 'HEAD'], wtPath));
  const commits = tips.filter(Boolean);
  if (commits.length === 0) return false;
  const excludedBase = baseCommit && commitExists(repoRoot, baseCommit) ? [baseCommit] : [];
  return git(repoRoot, [
    'rev-list', '--max-count=1', ...commits,
    '--not', ...excludedBase,
    '--exclude=omc-team/*', '--branches', '--tags', '--remotes',
  ]).length > 0;
}

function normalizeStatusPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('\"') && trimmed.endsWith('\"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function statusEntryPath(line: string): string {
  const payload = line.slice(3);
  const renameSeparator = ' -> ';
  const renameIndex = payload.indexOf(renameSeparator);
  return normalizeStatusPath(renameIndex >= 0 ? payload.slice(renameIndex + renameSeparator.length) : payload);
}

function isWorktreeDirtyExcept(wtPath: string, ignoredRootPaths: string[] = []): { dirty: boolean; entries: string[] } {
  try {
    const ignored = new Set(ignoredRootPaths);
    const entries = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: wtPath, encoding: 'utf-8', stdio: 'pipe', windowsHide: true })
      .split('\n')
      .filter(line => line.trim().length > 0);
    const relevantEntries = entries.filter(line => !ignored.has(statusEntryPath(line)));
    return { dirty: relevantEntries.length > 0, entries: relevantEntries };
  } catch {
    return { dirty: true, entries: ['git_status_failed'] };
  }
}

/**
 * Whether git holds the worktree's root AGENTS.md exactly as committed, with no modified, untracked or ignored copy. An install
 * writes text that differs from the committed file, so git reports it; a file git reports as unchanged holds no unsaved work.
 */
function rootAgentsUnchangedInGit(wtPath: string): boolean {
  // A folder without its own .git is not a worktree: git would read the repository it sits in.
  if (!existsSync(join(wtPath, '.git'))) return false;
  try {
    // --no-optional-locks: the check reads the status and does not rewrite the index.
    return execFileSync('git', ['--no-optional-locks', 'status', '--porcelain', '--ignored', '--', 'AGENTS.md'], { cwd: wtPath, encoding: 'utf-8', stdio: 'pipe', windowsHide: true }).trim() === '';
  } catch {
    return false;
  }
}

/** Get worktree metadata path. */
function getMetadataPath(repoRoot: string, teamName: string): string {
  return join(teamOmcRoot(repoRoot), 'state', 'team', sanitizeName(teamName), 'worktrees.json');
}

function getLegacyMetadataPath(repoRoot: string, teamName: string): string {
  return join(teamOmcRoot(repoRoot), 'state', 'team-bridge', sanitizeName(teamName), 'worktrees.json');
}


function getWorkerStateDir(repoRoot: string, teamName: string, workerName: string): string {
  return join(teamOmcRoot(repoRoot), 'state', 'team', sanitizeName(teamName), 'workers', sanitizeName(workerName));
}

function getRootAgentsBackupPath(repoRoot: string, teamName: string, workerName: string): string {
  return join(getWorkerStateDir(repoRoot, teamName, workerName), 'worktree-root-agents.json');
}

function readRootAgentsBackup(
  repoRoot: string,
  teamName: string,
  workerName: string,
): WorktreeRootAgentsBackup | null {
  const backupPath = getRootAgentsBackupPath(repoRoot, teamName, workerName);
  if (!existsSync(backupPath)) return null;
  try {
    return JSON.parse(readFileSync(backupPath, 'utf-8')) as WorktreeRootAgentsBackup;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[omc] warning: worktree root AGENTS backup parse error: ${msg}\n`);
    const error = new Error(`worktree_root_agents_backup_unreadable:${backupPath}:${msg}`);
    (error as Error & { code?: string }).code = 'worktree_root_agents_backup_unreadable';
    throw error;
  }
}

/**
 * A complete worker block that an earlier install left in the repository's AGENTS.md. A start marker without an end marker
 * before the next start marker is not matched, so the text after it is never cut.
 */
const WORKER_BLOCK = /<!-- OMC:TEAM:WORKER:START -->(?:(?!<!-- OMC:TEAM:WORKER:START -->)[\s\S])*?<!-- OMC:TEAM:WORKER:END -->\r?\n?/g;

/** The line that opens the repository rules inside a worker block, after the overlay. */
const RULES_LEAD = 'The rules of this repository follow this block. Follow them for code, style, tests and safety. For how to claim, report and finish team tasks, follow this block.';

/**
 * The root AGENTS.md a worker reads: the worker overlay block first, then the repository's own AGENTS.md without any worker
 * block, so a reinstall never holds two. Without an original (missing or blank), the overlay alone.
 */
export function composeRootAgents(overlay: string, original: string | undefined): string {
  const rules = original?.replace(WORKER_BLOCK, '');
  if (rules === undefined || rules.trim() === '') return overlay;
  return [
    '<!-- OMC:TEAM:WORKER:START -->',
    overlay.trimEnd(),
    '',
    RULES_LEAD,
    'If the rules look cut off at the end, read the rest of AGENTS.md from disk.',
    'Do not edit or commit AGENTS.md in this copy; report a needed change to the leader.',
    '<!-- OMC:TEAM:WORKER:END -->',
    '',
    rules,
  ].join('\n');
}

/**
 * The overlay a saved root AGENTS.md was composed from: the text of its worker block between the start marker and the rules.
 * A saved file without a worker block is the overlay itself.
 */
function overlayOfSavedContent(saved: string): string {
  const block = saved.match(WORKER_BLOCK)?.[0];
  if (block === undefined) return saved;
  const start = '<!-- OMC:TEAM:WORKER:START -->\n';
  const rulesAt = block.indexOf(`\n\n${RULES_LEAD}`);
  if (!block.startsWith(start) || rulesAt < 0) return saved;
  return block.slice(start.length, rulesAt);
}

/**
 * The overlay a backup reinstalls. A backup saved without overlayContent keeps it only inside installedContent, so it is taken from there.
 */
function savedOverlay(backup: WorktreeRootAgentsBackup): string {
  return backup.overlayContent ?? overlayOfSavedContent(backup.installedContent);
}

/** Whether a path stays inside its base once any link in it is followed. */
function resolvesInside(path: string, base: string): boolean {
  try {
    validateResolvedPath(path, base);
    return true;
  } catch {
    return false;
  }
}

/**
 * Install the generated worker overlay into the root of a native worker worktree.
 * Existing root AGENTS.md content is backed up under leader-owned state so cleanup
 * can safely restore it. Reinstalling preserves the first original backup instead
 * of treating an older managed overlay as user content. A copy left by an earlier
 * worktree, whose root AGENTS.md git holds unchanged, blocks nothing: it is set aside
 * under a new name and the install starts from the file in this worktree. The file
 * holds the overlay followed by the original, so the worker still gets the repository rules.
 */
export function installWorktreeRootAgents(
  teamName: string,
  workerName: string,
  repoRoot: string,
  worktreePath: string,
  overlayContent: string,
): void {
  // The worker worktree, its root AGENTS.md, and the backup all live under
  // teamOmcRoot(repoRoot) — which in a .omc-workspace layout sits ABOVE repoRoot.
  // Validate against the shared OMC root (and the worktree itself for AGENTS.md),
  // not the sub-repo, or multi-repo writes throw false path-traversal errors.
  const omcRoot = teamOmcRoot(repoRoot);
  validateResolvedPath(worktreePath, omcRoot);
  const agentsPath = join(worktreePath, 'AGENTS.md');
  const backupPath = getRootAgentsBackupPath(repoRoot, teamName, workerName);
  validateResolvedPath(backupPath, omcRoot);
  ensureDirWithMode(getWorkerStateDir(repoRoot, teamName, workerName));

  const copy = readRootAgentsBackup(repoRoot, teamName, workerName);
  // A copy with no unsaved change in its root AGENTS.md describes an earlier worktree: an earlier team's folder that went away,
  // or an install stopped before the file was written. It is kept aside, never deleted, and the install starts from the file here.
  const orphaned = copy !== null && rootAgentsUnchangedInGit(worktreePath);
  const previous = orphaned ? null : copy;
  // A link is judged by its own target before validateResolvedPath and any read, which both follow it. A link moved off the
  // target saved at install is a change, even when the new target is missing; without a backup, a link must stay in the worktree.
  const linkTarget = lstatSync(agentsPath, { throwIfNoEntry: false })?.isSymbolicLink()
    ? readlinkSync(agentsPath)
    : undefined;
  if (linkTarget !== undefined && (previous ? linkTarget !== previous.originalLink : !resolvesInside(agentsPath, worktreePath))) {
    const error = new Error(`agents_dirty: preserving modified worktree root AGENTS.md at ${agentsPath}`);
    (error as Error & { code?: string }).code = 'agents_dirty';
    throw error;
  }
  validateResolvedPath(agentsPath, worktreePath);
  const currentContent = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf-8') : undefined;
  if (previous && currentContent !== undefined && currentContent !== previous.installedContent) {
    const error = new Error(`agents_dirty: preserving modified worktree root AGENTS.md at ${agentsPath}`);
    (error as Error & { code?: string }).code = 'agents_dirty';
    throw error;
  }

  // The original is the file before the first install, so a reinstall never nests the overlay block inside itself.
  const composed = composeRootAgents(overlayContent, previous ? previous.originalContent : currentContent);
  const originalLink = previous ? undefined : linkTarget;
  const backup: WorktreeRootAgentsBackup = previous
    ? { ...previous, worktreePath, overlayContent, installedContent: composed, installedAt: new Date().toISOString() }
    : {
      worktreePath,
      hadOriginal: currentContent !== undefined,
      ...(currentContent !== undefined ? { originalContent: currentContent } : {}),
      ...(originalLink !== undefined ? { originalLink } : {}),
      overlayContent,
      installedContent: composed,
      installedAt: new Date().toISOString(),
    };
  if (orphaned) {
    const keptPath = `${backupPath}.orphan-${Date.now()}`;
    renameSync(backupPath, keptPath);
    process.stderr.write(`[omc] warning: kept the root AGENTS backup of an earlier worktree at ${keptPath}\n`);
  }
  atomicWriteJson(backupPath, backup);
  // Never write through a symlinked AGENTS.md (e.g. one pointing at the user's CLAUDE.md):
  // drop the link first so the composed file is written to the worktree file itself.
  if (lstatSync(agentsPath, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(agentsPath);
  writeFileSync(agentsPath, composed, 'utf-8');
}

/**
 * Restore or remove a managed worktree-root AGENTS.md when it is still unchanged.
 * If a worker edited AGENTS.md, leave it and report agents_dirty so cleanup can
 * preserve the worktree instead of overwriting user changes. A link is kept only
 * while it still points at the original target; any other link is agents_dirty.
 */
export function restoreWorktreeRootAgents(
  teamName: string,
  workerName: string,
  repoRoot: string,
  worktreePath?: string,
): WorktreeRootAgentsRestoreResult {
  const omcRoot = teamOmcRoot(repoRoot);
  const backupPath = getRootAgentsBackupPath(repoRoot, teamName, workerName);
  validateResolvedPath(backupPath, omcRoot);
  const backup = readRootAgentsBackup(repoRoot, teamName, workerName);
  if (!backup) return { restored: false, reason: 'no_backup' };

  const resolvedWorktreePath = worktreePath ?? backup.worktreePath;
  validateResolvedPath(resolvedWorktreePath, omcRoot);
  if (!existsSync(resolvedWorktreePath)) {
    try {
      unlinkSync(backupPath);
    } catch { /* backup already gone */ }
    return { restored: false, reason: 'worktree_missing' };
  }

  const agentsPath = join(resolvedWorktreePath, 'AGENTS.md');
  // lstat before any branch: a link is judged by its own target and is never read through or replaced.
  // A replaced link is reported before validateResolvedPath, which would follow it and reject a target outside the worktree.
  const agentsStat = lstatSync(agentsPath, { throwIfNoEntry: false });
  const linkTarget = agentsStat?.isSymbolicLink() ? readlinkSync(agentsPath) : undefined;
  if (linkTarget !== undefined && linkTarget !== backup.originalLink) {
    return { restored: false, reason: 'agents_dirty' };
  }
  // Checked before any content read or write. A kept link is only resolved here, never read or written through.
  validateResolvedPath(agentsPath, resolvedWorktreePath);
  const currentContent = agentsStat && linkTarget === undefined ? readFileSync(agentsPath, 'utf-8') : undefined;

  const isPartialInstallOriginal = backup.hadOriginal && currentContent === (backup.originalContent ?? '');
  if (currentContent !== undefined && currentContent !== backup.installedContent && !isPartialInstallOriginal) {
    return { restored: false, reason: 'agents_dirty' };
  }

  // A link that still points at the original target, left by an interrupted install, is kept and never written through.
  if (linkTarget === undefined) {
    if (backup.originalLink !== undefined) {
      if (agentsStat) unlinkSync(agentsPath);
      try {
        symlinkSync(backup.originalLink, agentsPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
        process.stderr.write(`[omc] warning: could not recreate worktree AGENTS.md link to ${backup.originalLink}: ${code}\n`);
        // No permission to create links (e.g. Windows): restore the content as a plain file instead.
        if (backup.hadOriginal) writeFileSync(agentsPath, backup.originalContent ?? '', 'utf-8');
      }
    } else if (backup.hadOriginal) {
      // Content already equal to the original needs no write.
      if (!isPartialInstallOriginal) writeFileSync(agentsPath, backup.originalContent ?? '', 'utf-8');
    } else if (agentsStat) {
      unlinkSync(agentsPath);
    }
  }

  try {
    unlinkSync(backupPath);
  } catch { /* backup already gone */ }
  return { restored: true };
}

/** Read worktree metadata, including legacy metadata for cleanup compatibility. */
function readMetadataResult(repoRoot: string, teamName: string): WorktreeMetadataReadResult {
  // Legacy first, so the canonical file's entry wins for a worker present in both.
  const paths = [getLegacyMetadataPath(repoRoot, teamName), getMetadataPath(repoRoot, teamName)];
  const byWorker = new Map<string, WorktreeInfo>();
  const issues: WorktreeMetadataReadIssue[] = [];
  for (const metaPath of paths) {
    if (!existsSync(metaPath)) continue;
    try {
      const entries = JSON.parse(readFileSync(metaPath, 'utf-8')) as WorktreeInfo[];
      for (const entry of entries) byWorker.set(entry.workerName, entry);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      issues.push({ path: metaPath, message });
      process.stderr.write(`[omc] warning: worktrees.json parse error at ${metaPath}: ${message}
`);
    }
  }
  return { entries: [...byWorker.values()], issues };
}

function readMetadata(repoRoot: string, teamName: string): WorktreeInfo[] {
  return readMetadataResult(repoRoot, teamName).entries;
}

/** Commit a worker worktree was started from, from the team metadata. Undefined when none is recorded. */
export function workerWorktreeBaseCommit(repoRoot: string, teamName: string, workerName: string): string | undefined {
  return readMetadata(repoRoot, teamName).find((entry) => entry.workerName === workerName)?.baseCommit;
}

/** The current HEAD commit of a worker worktree, used to record a per-task baseline when the task is claimed. */
export function workerWorktreeHead(wtPath: string): string | undefined {
  try {
    // A folder without its own .git is a copy folder above repositories: git would read the repository it sits in.
    if (!existsSync(join(wtPath, '.git'))) return undefined;
    return git(wtPath, ['rev-parse', '--verify', 'HEAD'], wtPath) || undefined;
  } catch {
    return undefined;
  }
}

/** The .omc/state hook bookkeeping of a worker worktree, which its status and its auto-commits leave out. */
const OMC_STATE_PATH = '.omc/state';
/** The file OMC writes its auto-commit hook into, relative to the worktree root. Worker edits to .claude/settings.json are the worker's own work. */
export const CLAUDE_HOOK_SETTINGS_PATH = '.claude/settings.local.json';
const OMC_STATE_EXCLUDE = `:(exclude)${OMC_STATE_PATH}`;

/** Git's stderr for a failed git command, or the error message when git wrote none. */
function gitFailureText(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const text = stderr ? String(stderr).trim() : '';
  return text || (error instanceof Error ? error.message : String(error));
}

/** Changes a worker worktree holds outside its overlay. `error` is git's failure when the status could not be read. */
export interface WorkerWorktreeChangeCheck {
  changed: boolean;
  error?: string;
}

/**
 * Whether a worker worktree has a status entry that `isOverlay` does not name. `isOverlay` gets the entry path and its two-letter
 * status code (`??` for untracked). A git failure counts as a change, so an unreadable worktree never passes as clean, and git's
 * message is returned as the cause.
 */
export function workerWorktreeChangesOutside(
  wtPath: string,
  isOverlay: (statusPath: string, status: string) => boolean,
): WorkerWorktreeChangeCheck {
  try {
    // --no-optional-locks: reading the status does not rewrite the index, so polling it never contends with the worker's own git commands.
    const entries = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', '.', OMC_STATE_EXCLUDE], { cwd: wtPath, encoding: 'utf-8', stdio: 'pipe', windowsHide: true })
      .split('\n')
      .filter(line => line.trim().length > 0);
    return { changed: entries.some(line => !isOverlay(statusEntryPath(line), line.slice(0, 2))) };
  } catch (error) {
    return { changed: true, error: gitFailureText(error) };
  }
}

/**
 * Commits the pending work of a worker worktree. `git add -A` stages what the repo does not ignore; then the files OMC writes are
 * unstaged, tracked or not: the `leaveOut` paths. The .omc/state bookkeeping is always left out.
 * Other `.claude/` files are the worker's work and are committed. Exclude pathspecs are not given to `add`: git refuses one that names an
 * ignored path, and that refusal fails the whole add. Returns git's failure message when a step fails, undefined when the work is
 * committed or nothing was pending.
 */
export function autoCommitWorkerWorktree(
  wtPath: string,
  leaveOut: readonly string[],
  message: string,
): string | undefined {
  const options = { cwd: wtPath, stdio: 'pipe' as const, windowsHide: true };
  try {
    execFileSync('git', ['add', '-A', '--', '.'], options);
    const unstage = [OMC_STATE_PATH, ...leaveOut];
    execFileSync('git', ['--literal-pathspecs', 'reset', '-q', '--', ...unstage], options);
  } catch (error) {
    return gitFailureText(error);
  }
  try {
    execFileSync('git', ['diff', '--cached', '--quiet'], options);
    return undefined;
  } catch {
    // Exit status 1: changes are staged, so they are committed below.
  }
  try {
    execFileSync('git', ['commit', '-m', message], options);
    return undefined;
  } catch (error) {
    return gitFailureText(error);
  }
}

/**
 * Whether the worktree root AGENTS.md still holds the overlay the leader installed, unchanged by the worker. False without a readable
 * install record, so an edit that cannot be verified counts as work.
 */
export function isInstalledRootAgentsOverlay(repoRoot: string, teamName: string, workerName: string, wtPath: string): boolean {
  try {
    const backup = readRootAgentsBackup(repoRoot, teamName, workerName);
    const agentsPath = join(wtPath, 'AGENTS.md');
    return backup !== null && existsSync(agentsPath) && readFileSync(agentsPath, 'utf-8') === backup.installedContent;
  } catch {
    return false;
  }
}

/**
 * Whether a worker worktree changed since its baseline commit: a tracked or untracked file differs, or a commit was made after that
 * commit. A task baseline is the worker worktree's HEAD when the task was claimed; without one, the worktree creation commit is used.
 * The root AGENTS.md is the worker overlay the leader installs (installWorktreeRootAgents), so it does not count. Undefined when the
 * baseline commit or the worktree cannot be read: the caller then treats the task as changed.
 */
export function workerWorktreeChanged(
  repoRoot: string,
  teamName: string,
  workerName: string,
  wtPath: string,
  baseCommitOverride?: string,
): boolean | undefined {
  try {
    if (!existsSync(wtPath)) return undefined;
    const baseCommit = baseCommitOverride || readMetadata(repoRoot, teamName).find((entry) => entry.workerName === workerName)?.baseCommit;
    if (!baseCommit) return undefined;
    // The root AGENTS.md is the leader-installed overlay and .omc/state/sessions is hook bookkeeping (read dedup and other session
    // state), neither of which is a worker change that needs a pull request.
    const excluded = ['--', '.', ':(exclude)AGENTS.md', ':(exclude).omc/state/sessions'];
    const uncommitted = git(repoRoot, ['status', '--porcelain', ...excluded], wtPath);
    const sinceBase = git(repoRoot, ['diff', '--name-only', baseCommit, ...excluded], wtPath);
    return uncommitted !== '' || sinceBase !== '';
  } catch {
    return undefined;
  }
}


function listRootAgentsBackupIssues(repoRoot: string, teamName: string, entries: WorktreeInfo[]): WorktreeMetadataReadIssue[] {
  const workersDir = join(teamOmcRoot(repoRoot), 'state', 'team', sanitizeName(teamName), 'workers');
  if (!existsSync(workersDir)) return [];
  const knownWorkers = new Set(entries.map((entry) => sanitizeName(entry.workerName)));
  const issues: WorktreeMetadataReadIssue[] = [];
  for (const workerName of readdirSync(workersDir)) {
    const backupPath = join(workersDir, workerName, 'worktree-root-agents.json');
    if (!existsSync(backupPath)) continue;
    try {
      JSON.parse(readFileSync(backupPath, 'utf-8')) as WorktreeRootAgentsBackup;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      issues.push({ path: backupPath, message: `worktree_root_agents_backup_unreadable:${workerName}:${message}` });
      continue;
    }
    if (!knownWorkers.has(sanitizeName(workerName))) {
      issues.push({
        path: backupPath,
        message: `orphaned_worktree_root_agents_backup:${workerName}`,
      });
    }
  }
  return issues;
}

/** Write native worktree metadata. */
function writeMetadata(repoRoot: string, teamName: string, entries: WorktreeInfo[]): void {
  const metaPath = getMetadataPath(repoRoot, teamName);
  validateResolvedPath(metaPath, join(teamOmcRoot(repoRoot), 'state', 'team'));
  ensureDirWithMode(join(teamOmcRoot(repoRoot), 'state', 'team', sanitizeName(teamName)));
  atomicWriteJson(metaPath, entries);
}

function recordMetadata(repoRoot: string, teamName: string, info: WorktreeInfo): void {
  const metaLockPath = getMetadataPath(repoRoot, teamName) + '.lock';
  withFileLockSync(metaLockPath, () => {
    const existing = readMetadata(repoRoot, teamName).filter(entry => entry.workerName !== info.workerName);
    writeMetadata(repoRoot, teamName, [...existing, info]);
  });
}

function forgetMetadataUnlocked(repoRoot: string, teamName: string, workerName: string): void {
  const existing = readMetadata(repoRoot, teamName).filter(entry => entry.workerName !== workerName);
  writeMetadata(repoRoot, teamName, existing);
  forgetLegacyMetadataUnlocked(repoRoot, teamName, workerName);
}

/** Drop the worker from the legacy file as well, or its legacy entry would come back on the next read. */
function forgetLegacyMetadataUnlocked(repoRoot: string, teamName: string, workerName: string): void {
  const legacyPath = getLegacyMetadataPath(repoRoot, teamName);
  if (!existsSync(legacyPath)) return;
  validateResolvedPath(legacyPath, join(teamOmcRoot(repoRoot), 'state', 'team-bridge'));
  let legacy: unknown;
  try {
    legacy = JSON.parse(readFileSync(legacyPath, 'utf-8'));
  } catch {
    return; // An unreadable legacy file yields no entries, so nothing can come back from it.
  }
  if (!Array.isArray(legacy)) return;
  const remaining = (legacy as WorktreeInfo[]).filter(entry => entry.workerName !== workerName);
  if (remaining.length !== legacy.length) atomicWriteJson(legacyPath, remaining);
}
function assertCompatibleExistingWorktree(
  repoRoot: string,
  wtPath: string,
  expectedBranch: string,
  mode: TeamWorktreeMode,
): void {
  const registeredBranch = getRegisteredWorktreeBranch(repoRoot, wtPath);
  if (!registeredBranch) {
    const error = new Error(`worktree_path_mismatch: existing path is not a registered git worktree: ${wtPath}`);
    (error as Error & { code?: string }).code = 'worktree_path_mismatch';
    throw error;
  }

  if (isWorktreeDirty(wtPath)) {
    const error = new Error(`worktree_dirty: preserving dirty worker worktree at ${wtPath}`);
    (error as Error & { code?: string }).code = 'worktree_dirty';
    throw error;
  }

  if (mode === 'named' && registeredBranch !== expectedBranch) {
    const error = new Error(`worktree_mismatch: expected branch ${expectedBranch} at ${wtPath}, found ${registeredBranch}`);
    (error as Error & { code?: string }).code = 'worktree_mismatch';
    throw error;
  }

  if (mode === 'detached' && registeredBranch !== 'HEAD') {
    const error = new Error(`worktree_mismatch: expected detached worktree at ${wtPath}, found ${registeredBranch}`);
    (error as Error & { code?: string }).code = 'worktree_mismatch';
    throw error;
  }
}

export function normalizeTeamWorktreeMode(value: unknown): TeamWorktreeMode {
  if (typeof value !== 'string') return 'disabled';
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'enabled', 'detached'].includes(normalized)) return 'detached';
  if (['branch', 'named', 'named-branch'].includes(normalized)) return 'named';
  return 'disabled';
}

const INSTALL_IN_WORKTREE_ADVICE = 'Install dependencies in this worktree before you trust test results.';
const MAY_NEED_INSTALL_ADVICE = 'The worker may need to install dependencies.';

/** The advice a worker gets, after the stderr line, for each reason the leader's packages were not linked. */
const PACKAGE_LINK_ADVICE: Record<NodeModulesLinkSkip, string | undefined> = {
  workspaces: `Imports may resolve to the leader checkout. ${INSTALL_IN_WORKTREE_ADVICE}`,
  different_dependencies: `Imports may resolve to the leader checkout. ${INSTALL_IN_WORKTREE_ADVICE}`,
  no_node_modules: MAY_NEED_INSTALL_ADVICE,
  not_ignored: MAY_NEED_INSTALL_ADVICE,
  failed: MAY_NEED_INSTALL_ADVICE,
  no_package_json: undefined,
  already_present: undefined,
};

/**
 * Ensure a worker worktree exists according to the selected opt-in mode.
 * Disabled mode is a no-op. Existing clean compatible worktrees are reused;
 * dirty or mismatched existing worktrees throw without deleting files.
 */
export function ensureWorkerWorktree(
  teamName: string,
  workerName: string,
  repoRoot: string,
  options: EnsureWorkerWorktreeOptions = {},
): EnsureWorkerWorktreeResult | null {
  const mode = options.mode ?? 'disabled';
  if (mode === 'disabled') return null;
  if (options.resumeBranch !== undefined && mode !== 'named') {
    throw new Error('resume_branch_requires_named_mode');
  }

  // Metadata names the repository's top level, so a start from a subdirectory records the same repository as a start from the root.
  const gitRoot = gitTopLevel(repoRoot);
  if (!gitRoot) {
    throw new Error(`not_a_git_repository: ${repoRoot}`);
  }
  if (options.requireCleanLeader !== false) {
    assertCleanLeaderWorktree(repoRoot);
  }

  const wtPath = getWorktreePath(repoRoot, teamName, workerName);
  const branch = mode === 'named'
    ? (options.resumeBranch ?? getBranchName(teamName, workerName))
    : 'HEAD';
  validateResolvedPath(wtPath, join(teamOmcRoot(repoRoot), 'team'));

  try {
    execFileSync('git', ['worktree', 'prune'], { cwd: repoRoot, stdio: 'pipe', windowsHide: true });
  } catch { /* ignore */ }

  if (existsSync(wtPath)) {
    assertCompatibleExistingWorktree(repoRoot, wtPath, branch, mode);
    const info: EnsureWorkerWorktreeResult = {
      path: wtPath,
      branch,
      workerName,
      teamName,
      createdAt: new Date().toISOString(),
      repoRoot: gitRoot,
      mode,
      detached: isDetached(wtPath),
      created: false,
      reused: true,
      baseCommit: readMetadata(repoRoot, teamName).find((entry) => entry.workerName === workerName)?.baseCommit,
    };
    recordMetadata(repoRoot, teamName, info);
    return info;
  }

  const wtDir = join(teamOmcRoot(repoRoot), 'team', sanitizeName(teamName), 'worktrees');
  ensureDirWithMode(wtDir);

  // A resumed branch that exists only on origin starts from its remote commit: the work the user named, not the leader's HEAD.
  const args = mode === 'named'
    ? (options.resumeBranch !== undefined && localBranchExists(repoRoot, branch)
      ? ['worktree', 'add', wtPath, branch]
      : options.resumeBranch !== undefined && originBranchExists(repoRoot, branch)
        ? ['worktree', 'add', '-b', branch, wtPath, `origin/${branch}`]
        : ['worktree', 'add', '-b', branch, wtPath, options.baseRef ?? 'HEAD'])
    : ['worktree', 'add', '--detach', wtPath, options.baseRef ?? 'HEAD'];
  execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe', windowsHide: true });

  const info: EnsureWorkerWorktreeResult = {
    path: wtPath,
    branch,
    workerName,
    teamName,
    createdAt: new Date().toISOString(),
    repoRoot: gitRoot,
    mode,
    detached: mode === 'detached',
    created: true,
    reused: false,
    baseCommit: git(repoRoot, ['rev-parse', 'HEAD'], wtPath),
  };
  recordMetadata(repoRoot, teamName, info);
  if (options.linkNodeModules === true) {
    const link = linkNodeModules(gitRoot, wtPath);
    if (!link.linked) {
      info.packagesNotLinked = link.reason;
      const advice = PACKAGE_LINK_ADVICE[link.reason];
      if (advice) {
        process.stderr.write(`[omc] node_modules not linked for ${workerName}: ${link.reason}. ${advice}\n`);
      }
    }
  }
  return info;
}

/** Legacy creation helper: create or reuse a named-branch worker worktree. */
export function createWorkerWorktree(
  teamName: string,
  workerName: string,
  repoRoot: string,
  baseBranch?: string,
): WorktreeInfo {
  const info = ensureWorkerWorktree(teamName, workerName, repoRoot, {
    mode: 'named',
    baseRef: baseBranch,
    requireCleanLeader: false,
  });
  if (!info) throw new Error('worktree creation unexpectedly disabled');
  return info;
}

/** An error whose message starts with its code, the form the team layer matches on. */
function codedError(code: string, detail: string): Error {
  const error = new Error(`${code}: ${detail}`);
  (error as Error & { code?: string }).code = code;
  return error;
}

/**
 * Ensures a worker folder with one copy per repository of a workspace. Each copy is a worktree of its repository: on the worker
 * branch in named mode, detached in detached mode. The leader's repositories must be clean. A compatible clean folder is reused;
 * anything else throws. A new folder comes out whole or not at all.
 */
export function ensureWorkerWorkspaceCopies(
  teamName: string,
  workerName: string,
  leaderCwd: string,
  repos: WorkspaceRepo[],
  options: { mode: TeamWorktreeMode; linkNodeModules?: boolean },
): EnsureWorkerWorktreeResult {
  const { mode } = options;
  if (mode === 'disabled') throw new Error('worktree_mode_disabled: workspace copies need the detached or named worktree mode');
  for (const repo of repos) assertCleanLeaderWorktree(repo.repoRoot, repo.name);

  const wtPath = getWorktreePath(leaderCwd, teamName, workerName);
  validateResolvedPath(wtPath, join(teamOmcRoot(leaderCwd), 'team'));
  if (existsSync(wtPath)) return reuseWorkspaceCopies(teamName, workerName, leaderCwd, wtPath, repos, mode);

  const plans: WorkspaceCopyPlan[] = repos.map((repo) => ({
    name: repo.name,
    repoRoot: repo.repoRoot,
    baseCommit: git(repo.repoRoot, ['rev-parse', 'HEAD']),
    branch: mode === 'named' ? getBranchName(teamName, workerName) : null,
  }));
  const base: EnsureWorkerWorktreeResult = {
    path: wtPath,
    branch: mode === 'named' ? getBranchName(teamName, workerName) : 'HEAD',
    workerName,
    teamName,
    createdAt: new Date().toISOString(),
    repoRoot: leaderCwd,
    mode,
    detached: mode === 'detached',
    created: true,
    reused: false,
  };
  // The entry is recorded once every copy is checked, before the first one is made. A failure that leaves no leftovers drops it again.
  let recorded = false;
  let copies: WorkspaceCopy[];
  try {
    copies = createWorkspaceCopies(wtPath, plans, (checked) => {
      recordMetadata(leaderCwd, teamName, { ...base, members: checked });
      recorded = true;
    });
  } catch (error) {
    const leftovers = error instanceof WorkspaceCopyError ? error.leftovers : [];
    if (recorded && leftovers.length === 0) forgetMetadata(leaderCwd, teamName, workerName);
    throw error;
  }
  writeWorkspaceFolderMarker(leaderCwd, wtPath);

  let packagesNotLinked: NodeModulesLinkSkip | undefined;
  if (options.linkNodeModules === true) {
    for (const copy of copies) {
      const link = linkNodeModules(copy.repoRoot, copy.path);
      if (link.linked) continue;
      if (link.reason === 'workspaces' || link.reason === 'different_dependencies') packagesNotLinked = link.reason;
      const advice = PACKAGE_LINK_ADVICE[link.reason];
      if (advice) {
        process.stderr.write(`[omc] node_modules not linked for ${workerName} in ${copy.name}: ${link.reason}. ${advice}\n`);
      }
    }
  }
  return { ...base, members: copies, ...(packagesNotLinked ? { packagesNotLinked } : {}) };
}

/** Reuses a worker folder of the same copies when each copy is still a clean worktree on the expected branch. */
function reuseWorkspaceCopies(
  teamName: string,
  workerName: string,
  leaderCwd: string,
  wtPath: string,
  repos: WorkspaceRepo[],
  mode: TeamWorktreeMode,
): EnsureWorkerWorktreeResult {
  const members = readMetadata(leaderCwd, teamName).find((entry) => entry.workerName === workerName)?.members;
  const sameRepos = members !== undefined
    && members.length === repos.length
    && repos.every((repo) => members.some((member) => member.name === repo.name
      && canonicalPathForComparison(member.repoRoot) === canonicalPathForComparison(repo.repoRoot)));
  if (!members || !sameRepos) {
    throw codedError('worktree_path_mismatch', `existing path does not hold a copy of each of these repositories: ${wtPath}`);
  }
  const branch = mode === 'named' ? getBranchName(teamName, workerName) : 'HEAD';
  for (const member of members) {
    if (getRegisteredWorktreeBranch(member.repoRoot, member.path) !== branch) {
      throw codedError('worktree_path_mismatch', `${member.name} copy is not a registered worktree on ${branch}: ${member.path}`);
    }
  }
  for (const member of members) {
    if (isWorkspaceCopyDirty(member.path)) {
      throw codedError('worktree_dirty', `preserving ${member.path}: ${member.name} has uncommitted changes`);
    }
  }
  const info: EnsureWorkerWorktreeResult = {
    path: wtPath,
    branch,
    workerName,
    teamName,
    createdAt: new Date().toISOString(),
    repoRoot: leaderCwd,
    mode,
    detached: mode === 'detached',
    created: false,
    reused: true,
    members,
  };
  recordMetadata(leaderCwd, teamName, info);
  return info;
}

function forgetMetadata(repoRoot: string, teamName: string, workerName: string): void {
  withFileLockSync(`${getMetadataPath(repoRoot, teamName)}.lock`, () => {
    forgetMetadataUnlocked(repoRoot, teamName, workerName);
  });
}

/**
 * With OMC_STATE_DIR set, a worker folder outside the workspace has neither a marker nor a repository, so its hooks would
 * share the non-git state. It gets a marker that holds only the workspace identifier: the marker's own id, or a name built
 * from the workspace path.
 */
function writeWorkspaceFolderMarker(leaderCwd: string, wtPath: string): void {
  if (!process.env.OMC_STATE_DIR) return;
  const workspaceRoot = findWorkspaceRoot(leaderCwd) ?? resolve(leaderCwd);
  const rel = relative(workspaceRoot, resolve(wtPath));
  if (rel !== '' && rel.split(sep)[0] !== '..' && !isAbsolute(rel)) return;
  const id = readWorkspaceMarkerConfig(workspaceRoot).id
    || `${basename(workspaceRoot)}-${createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 16)}`;
  atomicWriteJson(join(wtPath, WORKSPACE_MARKER), { id });
}

/** Whether a copy holds work, ignoring the hook settings file OMC leaves in it. */
function isWorkspaceCopyDirty(copyPath: string): boolean {
  return isWorktreeDirtyExcept(copyPath, isUntrackedHookSettingsLeftover(copyPath) ? [CLAUDE_HOOK_SETTINGS_PATH] : []).dirty;
}

/**
 * Refuses a worker folder with copies that holds work: a copy with uncommitted changes, or a folder entry or .omc file that
 * the folder does not own.
 */
function assertWorkspaceCopiesClean(wtPath: string, copies: WorkspaceCopy[]): void {
  for (const copy of copies) {
    if (existsSync(copy.path) && isWorkspaceCopyDirty(copy.path)) {
      throw codedError('worktree_dirty', `preserving ${copy.path}: ${copy.name} has uncommitted changes`);
    }
  }
  const stray = strayFolderEntries(wtPath, [...copies.map((copy) => copy.name), 'AGENTS.md', WORKSPACE_MARKER, '.omc']);
  if (stray.length > 0) throw codedError('worktree_dirty', `preserving ${wtPath}: unexpected entries ${stray.join(', ')}`);
  // The folder is not a repository, so its settings file is never tracked: only OMC's own leftover may be removed with it.
  const folderSettings = join(wtPath, CLAUDE_HOOK_SETTINGS_PATH);
  if (lstatSync(folderSettings, { throwIfNoEntry: false }) && !isOmcHookSettingsLeftover(folderSettings)) {
    throw codedError('worktree_dirty', `preserving ${folderSettings}: it holds settings other than the OMC hook`);
  }
  const omc = omcLocalEntries(join(wtPath, '.omc'));
  if (omc.length > 0) throw codedError('worktree_dirty', `preserving ${wtPath}: ${omc.join(', ')}`);
}

interface WorkerRemovalOptions {
  /** The changes of a dirty worktree are preserved by a snapshot before removal (OMC_PRESERVE_DIRTY). */
  dirtyPreserved?: boolean;
}

function isAncestorCommit(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, stdio: 'pipe', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/** The stack_base_unavailable error a stacked claim reports, with the reason in its message. */
function stackBaseUnavailable(reason: string): Error {
  const error = new Error(`stack_base_unavailable: ${reason}`);
  (error as Error & { code?: string }).code = 'stack_base_unavailable';
  return error;
}

/**
 * Fast-forward a clean worker worktree onto the completion commit of the base task (baseRef), so a stacked task
 * starts from exactly that commit. Throws stack_base_unavailable when the worktree is missing or dirty, or HEAD and
 * the base commit have diverged. A worktree that already holds the base commit is left as it is. Never rebases or merges.
 */
export function advanceWorkerWorktreeToBase(
  teamName: string,
  workerName: string,
  repoRoot: string,
  baseRef: string,
): void {
  const fail = (reason: string): never => {
    throw stackBaseUnavailable(reason);
  };
  const wtPath = getWorktreePath(repoRoot, teamName, workerName);
  if (!existsSync(wtPath)) fail(`no worktree for ${workerName}`);
  // The managed root AGENTS.md overlay is installed in every worker worktree, so it is not worker work,
  // unless the worker edited it: the overlay is then the only dirty file and an edit to it must still block.
  const backup = readRootAgentsBackup(repoRoot, teamName, workerName);
  if (isWorktreeDirtyExcept(wtPath, backup ? ['AGENTS.md'] : []).dirty) fail(`worktree of ${workerName} has uncommitted changes`);
  if (backup) {
    const agentsPath = join(wtPath, 'AGENTS.md');
    const agentsStat = lstatSync(agentsPath, { throwIfNoEntry: false });
    // A link is read through, so a link to a file with the same text would pass the content check: only the link saved at install counts.
    if (agentsStat?.isSymbolicLink() && readlinkSync(agentsPath) !== backup.originalLink) {
      fail(`agents_dirty: ${workerName} replaced the managed root AGENTS.md with a link`);
    }
    let current = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf-8') : undefined;
    // A missing overlay of a worktree that had no AGENTS.md of its own is what a stopped install leaves behind: it is
    // installed again from the saved copy. When that fails, the error names the saved copy and what to do with it.
    if (current === undefined && !backup.hadOriginal) {
      try {
        installWorktreeRootAgents(teamName, workerName, repoRoot, wtPath, savedOverlay(backup));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        fail(`agents_dirty: the managed root AGENTS.md of ${workerName} is missing and could not be installed again (${reason}). `
          + `Its saved content is in ${getRootAgentsBackupPath(repoRoot, teamName, workerName)} (field installedContent): `
          + `write it to ${agentsPath}, then claim the task again.`);
      }
      current = backup.installedContent;
    }
    const partialInstall = backup.hadOriginal && current === (backup.originalContent ?? '');
    // A deleted tracked overlay is a change: git does not report an ignored AGENTS.md, so it must be checked here.
    if (current === undefined) fail(`agents_dirty: ${workerName} deleted the managed root AGENTS.md`);
    if (current !== backup.installedContent && !partialInstall) {
      fail(`agents_dirty: ${workerName} edited the managed root AGENTS.md`);
    }
  }
  if (isAncestorCommit(wtPath, baseRef, 'HEAD')) return;
  if (!isAncestorCommit(wtPath, 'HEAD', baseRef)) fail(`HEAD of ${workerName} has diverged from ${baseRef}`);
  // A root AGENTS.md change in the base would block the fast-forward over the overlay: restore the original before
  // merging, then reinstall the overlay over the base's AGENTS.md, whether the merge succeeds or throws.
  const baseChangesAgents = backup !== null
    && git(repoRoot, ['diff', '--name-only', 'HEAD', baseRef, '--'], wtPath).split('\n').includes('AGENTS.md');
  if (backup && baseChangesAgents) {
    if (!restoreWorktreeRootAgents(teamName, workerName, repoRoot, wtPath).restored) {
      fail(`agents_dirty: ${workerName} edited the managed root AGENTS.md`);
    }
    try {
      git(repoRoot, ['merge', '--ff-only', baseRef], wtPath);
    } finally {
      installWorktreeRootAgents(teamName, workerName, repoRoot, wtPath, savedOverlay(backup));
    }
    return;
  }
  git(repoRoot, ['merge', '--ff-only', baseRef], wtPath);
}

/**
 * Claim check for the worker that owns the base task: its HEAD must already hold the base's completion commit. Its
 * worktree is left as it is, since it may hold the worker's own later commits. Throws stack_base_unavailable otherwise.
 */
export function assertWorkerWorktreeHasBase(teamName: string, workerName: string, repoRoot: string, baseRef: string): void {
  const wtPath = getWorktreePath(repoRoot, teamName, workerName);
  if (!existsSync(wtPath)) throw stackBaseUnavailable(`no worktree for ${workerName}`);
  if (!isAncestorCommit(wtPath, baseRef, 'HEAD')) {
    throw stackBaseUnavailable(
      `HEAD of ${workerName} does not contain the base commit ${baseRef}, the commit the base task completed with. `
      + 'Put the work of this task on a branch that starts from that commit, or give the task to another worker.',
    );
  }
}

const isJsonObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The matcher and the commit-message marker of the auto-commit hook that worker-commit-cadence.ts writes. The two must match that
 * module: a hook that does not carry the marker is the worker's own and keeps its file.
 */
const AUTO_COMMIT_HOOK_MATCHER = 'Write|Edit|MultiEdit';
const AUTO_COMMIT_HOOK_MARKER = 'auto-commit by worker ';

/**
 * Whether a settings file holds nothing but the auto-commit hook or an empty object: `{}`, or a `hooks` object whose only entry is
 * PostToolUse, and whose groups hold only auto-commit hooks. Any other key, or a hook of the worker's own, keeps the file. A symlink is
 * never leftover.
 */
function isOmcHookSettingsLeftover(settingsPath: string): boolean {
  let parsed: unknown;
  try {
    if (lstatSync(settingsPath).isSymbolicLink()) return false;
    parsed = JSON.parse(readFileSync(settingsPath, 'utf-8'));
  } catch {
    return false;
  }
  if (!isJsonObject(parsed)) return false;
  const keys = Object.keys(parsed);
  if (keys.length === 0) return true;
  if (keys.join(',') !== 'hooks') return false;
  const hooks = parsed.hooks;
  return isJsonObject(hooks)
    && Object.keys(hooks).join(',') === 'PostToolUse'
    && Array.isArray(hooks.PostToolUse)
    && hooks.PostToolUse.every(isAutoCommitOnlyGroup);
}

/** A PostToolUse group that holds only auto-commit hooks: removing them leaves the group empty, so the group is dropped. */
function isAutoCommitOnlyGroup(group: unknown): boolean {
  if (!isJsonObject(group) || group.matcher !== AUTO_COMMIT_HOOK_MATCHER) return false;
  const hooks = group.hooks ?? [];
  return Array.isArray(hooks) && hooks.every((hook: unknown) => isJsonObject(hook)
    && typeof hook.command === 'string' && hook.command.includes(AUTO_COMMIT_HOOK_MARKER));
}

/**
 * The worker's hook settings file is OMC leftover that git does not track: git status lists it as untracked, and nothing in it is
 * the worker's work. A tracked file is never leftover, since removing it would discard a committed change.
 */
function isUntrackedHookSettingsLeftover(wtPath: string): boolean {
  if (!isOmcHookSettingsLeftover(join(wtPath, CLAUDE_HOOK_SETTINGS_PATH))) return false;
  try {
    const tracked = execFileSync('git', ['ls-files', '--', CLAUDE_HOOK_SETTINGS_PATH], { cwd: wtPath, encoding: 'utf-8', stdio: 'pipe', windowsHide: true });
    return tracked.trim() === '';
  } catch {
    return false;
  }
}

/** Deletes the hook settings file when it is an untracked leftover, so `git worktree remove` does not find it. */
function removeUntrackedHookSettingsLeftover(wtPath: string): void {
  if (isUntrackedHookSettingsLeftover(wtPath)) rmSync(join(wtPath, CLAUDE_HOOK_SETTINGS_PATH), { force: true });
}

/**
 * Dry-run validation for worker worktree removal. This does not restore/remove
 * managed root AGENTS.md and does not delete backup state.
 */
export function checkWorkerWorktreeRemovalSafety(
  teamName: string,
  workerName: string,
  repoRoot: string,
  worktreePath?: string,
  options: WorkerRemovalOptions = {},
): void {
  const wtPath = worktreePath ?? getWorktreePath(repoRoot, teamName, workerName);
  const backup = readRootAgentsBackup(repoRoot, teamName, workerName);

  if (!existsSync(wtPath)) return;

  validateWorktreeRemovalTarget({
    candidatePath: wtPath,
    expectedRoots: [join(teamOmcRoot(repoRoot), 'team', sanitizeName(teamName), 'worktrees')],
    mainRepoRoots: [repoRoot],
  });

  let ignoreRootAgents = false;
  if (backup) {
    const agentsPath = join(wtPath, 'AGENTS.md');
    // A link is judged by its own target before validateResolvedPath, which would follow it and reject a target outside the worktree.
    const agentsStat = lstatSync(agentsPath, { throwIfNoEntry: false });
    if (agentsStat?.isSymbolicLink() && readlinkSync(agentsPath) !== backup.originalLink) {
      const error = new Error(`agents_dirty: preserving modified worktree root AGENTS.md at ${agentsPath}`);
      (error as Error & { code?: string }).code = 'agents_dirty';
      throw error;
    }
    validateResolvedPath(agentsPath, wtPath);
    const currentContent = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf-8') : undefined;
    const isPartialInstallOriginal = backup.hadOriginal && currentContent === (backup.originalContent ?? '');
    // A deleted overlay is a change only when the worktree had an AGENTS.md of its own (hadOriginal): an install that
    // stopped before the overlay was written leaves nothing to keep.
    const deletedWithoutOriginal = currentContent === undefined && !backup.hadOriginal;
    if (currentContent !== backup.installedContent && !isPartialInstallOriginal && !deletedWithoutOriginal) {
      const error = new Error(`agents_dirty: preserving modified worktree root AGENTS.md at ${agentsPath}`);
      (error as Error & { code?: string }).code = 'agents_dirty';
      throw error;
    }
    ignoreRootAgents = true;
  }

  // A folder with copies is not a repository: its copies are judged one by one, and git never runs in the folder itself.
  const copies = readMetadata(repoRoot, teamName).find((entry) => entry.workerName === workerName)?.members;
  if (copies) {
    assertWorkspaceCopiesClean(wtPath, copies);
    return;
  }

  const ignored: string[] = ignoreRootAgents ? ['AGENTS.md'] : [];
  if (isUntrackedHookSettingsLeftover(wtPath)) ignored.push(CLAUDE_HOOK_SETTINGS_PATH);
  const dirtyCheck = isWorktreeDirtyExcept(wtPath, ignored);
  if (dirtyCheck.dirty && !options.dirtyPreserved) {
    const error = new Error(`worktree_dirty: preserving dirty worker worktree at ${wtPath}`);
    (error as Error & { code?: string }).code = 'worktree_dirty';
    throw error;
  }
}

/**
 * Prepare a worker worktree for later removal without deleting the worktree.
 *
 * This is transactional with respect to managed root AGENTS.md overlays: it first
 * validates the overlay is restorable and that no non-overlay files are dirty.
 * Only after that dry-run succeeds does it restore/remove AGENTS.md and delete
 * the backup. If any other dirty file exists, the worker pane/config can remain
 * intact with the managed overlay and backup still available for a later retry.
 */
export function prepareWorkerWorktreeForRemoval(
  teamName: string,
  workerName: string,
  repoRoot: string,
  worktreePath?: string,
  options: WorkerRemovalOptions = {},
): void {
  const wtPath = worktreePath ?? getWorktreePath(repoRoot, teamName, workerName);
  checkWorkerWorktreeRemovalSafety(teamName, workerName, repoRoot, wtPath, options);

  const agentsRestore = restoreWorktreeRootAgents(teamName, workerName, repoRoot, wtPath);
  if (agentsRestore.reason === 'agents_dirty') {
    const error = new Error(`agents_dirty: preserving modified worktree root AGENTS.md at ${join(wtPath, 'AGENTS.md')}`);
    (error as Error & { code?: string }).code = 'agents_dirty';
    throw error;
  }
}

/**
 * Removes a worker folder that holds copies. Every copy is checked before anything is removed: its registration, its commits
 * and its work. Then the links, the copies and their branches go, with no --force and no prune. A copy an earlier call already
 * removed is skipped, so a failed call can be retried. Runs under the metadata lock.
 */
function removeWorkspaceCopies(
  teamName: string,
  workerName: string,
  repoRoot: string,
  wtPath: string,
  members: WorkspaceCopy[],
): void {
  const branch = getBranchName(teamName, workerName);
  const pending = members.filter((copy) => existsSync(copy.path) || isRegisteredWorktreePath(copy.repoRoot, copy.path));
  for (const copy of pending) {
    const owner = foreignWorktreeRegistration(copy.repoRoot, copy.path);
    if (owner) {
      throw codedError('worktree_foreign_registration', `preserving ${copy.path}, its .git file names ${owner} rather than ${copy.repoRoot}; check that the directory holds nothing you need, remove that directory by hand, then retry the team shutdown`);
    }
    if (hasCommitsOnlyOnWorkerRefs(copy.repoRoot, copy.path, branch, copy.baseCommit)) {
      throw codedError('worktree_unmerged', `preserving ${copy.path} because it holds commits that only worker branches have; nothing merges them at shutdown, so merge them by hand with ${mergeByHandCommands(copy.repoRoot, copy.path, branch)} run in ${copy.repoRoot}, or discard the commits, then retry`);
    }
  }
  prepareWorkerWorktreeForRemoval(teamName, workerName, repoRoot, wtPath);

  for (const copy of pending.filter((item) => existsSync(item.path))) {
    const unlinked = unlinkNodeModules(copy.repoRoot, copy.path);
    // Windows follows a junction that a removal reaches, so the copy stays while any link into the leader or unreadable directory remains.
    if (process.platform === 'win32' && unlinked.remaining.length > 0) {
      throw codedError('worktree_package_links_remain', `not removing ${copy.path}, links into the leader's node_modules, or directories that could not be read, remain (${unlinked.remaining.join(', ')}); remove each listed path with rmdir <path>, never recursively, then retry the team shutdown`);
    }
  }

  for (const copy of pending) {
    removeUntrackedHookSettingsLeftover(copy.path);
    try {
      execFileSync('git', ['worktree', 'remove', copy.path], { cwd: copy.repoRoot, stdio: 'pipe', windowsHide: true });
    } catch (err) {
      const detail = err instanceof Error && err.message ? `: ${err.message}` : '';
      throw codedError('worktree_remove_failed', `preserving ${copy.path}${detail}`);
    }
    if (copy.branch !== null) {
      try {
        execFileSync('git', ['branch', '-D', copy.branch], { cwd: copy.repoRoot, stdio: 'pipe', windowsHide: true });
      } catch { /* the branch may already be gone */ }
    }
  }

  const omc = omcLocalEntries(join(wtPath, '.omc'));
  if (omc.length > 0) throw codedError('worktree_dirty', `preserving ${wtPath}: ${omc.join(', ')}`);
  const folderSettings = join(wtPath, CLAUDE_HOOK_SETTINGS_PATH);
  if (isOmcHookSettingsLeftover(folderSettings)) rmSync(folderSettings, { force: true });
  for (const path of [join(wtPath, '.omc'), join(wtPath, WORKSPACE_MARKER)]) {
    rmSync(path, { recursive: true, force: true });
  }
  removeEmptyDirectory(join(wtPath, '.claude'));
  removeEmptyDirectory(wtPath);
  const rest = existsSync(wtPath) ? readdirSync(wtPath) : [];
  if (rest.length > 0) throw codedError('worktree_dirty', `preserving ${wtPath}: ${rest.join(', ')}`);
  forgetMetadataUnlocked(repoRoot, teamName, workerName);
}

function removeEmptyDirectory(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    // Absent, or not empty: a non-empty folder is reported by the caller.
  }
}

/**
 * The git commands that merge by hand the commits a worker worktree holds outside every other ref, run in gitRoot. A named
 * worktree has its branch. A detached one has none, so its HEAD commit is named by its SHA.
 */
function mergeByHandCommands(gitRoot: string, wtPath: string, branch: string): string {
  const branchExists = localBranchExists(gitRoot, branch);
  const commands = branchExists ? [`\`git merge ${branch}\``] : [];
  if (!branchExists || isDetached(wtPath)) {
    commands.push(`\`git merge ${git(gitRoot, ['rev-parse', 'HEAD'], wtPath)}\``);
  }
  return commands.join(' and ');
}

/** Remove a worker's worktree and branch, preserving dirty worktrees and unmerged commits. */
export function removeWorkerWorktree(
  teamName: string,
  workerName: string,
  repoRoot: string,
  leaderCwd: string = repoRoot,
): void {
  const wtPath = getWorktreePath(repoRoot, teamName, workerName);
  const branch = getBranchName(teamName, workerName);
  const metaLockPath = `${getMetadataPath(repoRoot, teamName)}.lock`;

  withFileLockSync(metaLockPath, () => {
    // The worktree is registered in the repository it was created from. For a team started in a submodule that is the
    // submodule, while the state root (repoRoot) is the superproject's .omc. Metadata whose repoRoot is gone falls back to leaderCwd.
    const entry = readMetadata(repoRoot, teamName).find((item) => item.workerName === workerName);
    if (entry?.members) {
      removeWorkspaceCopies(teamName, workerName, repoRoot, wtPath, entry.members);
      return;
    }
    // A failed hire is rolled back here: with nothing recorded, no folder and no repository under leaderCwd, there is nothing to remove, and git must not run.
    if (!entry && !existsSync(wtPath) && gitTopLevel(leaderCwd) === undefined) return;
    const gitRoot = entry?.repoRoot && existsSync(entry.repoRoot) ? entry.repoRoot : leaderCwd;
    const owner = foreignWorktreeRegistration(gitRoot, wtPath);
    if (owner) {
      const error = new Error(`worktree_foreign_registration: preserving ${wtPath}, its .git file names ${owner} rather than ${gitRoot}; check that the directory holds nothing you need, remove that directory by hand, then retry the team shutdown`);
      (error as Error & { code?: string }).code = 'worktree_foreign_registration';
      throw error;
    }
    const baseCommit = entry?.baseCommit;
    if (hasCommitsOnlyOnWorkerRefs(gitRoot, wtPath, branch, baseCommit)) {
      const error = new Error(`worktree_unmerged: preserving worker worktree at ${wtPath} because it holds commits that only worker branches have; nothing merges them at shutdown, so merge them by hand with ${mergeByHandCommands(gitRoot, wtPath, branch)} run in ${gitRoot}, or discard the commits, then retry`);
      (error as Error & { code?: string }).code = 'worktree_unmerged';
      throw error;
    }

    // With OMC_PRESERVE_DIRTY set, the changes of a dirty worker are copied first (the copy outside the worktree survives the removal),
    // so the dirty refusal is not needed: the copy is the protection, and a forced removal then drops the worktree.
    const preserveMode = preserveModeFromEnv(process.env.OMC_PRESERVE_DIRTY);
    const preserving = preserveMode !== 'off';
    prepareWorkerWorktreeForRemoval(teamName, workerName, repoRoot, wtPath, { dirtyPreserved: preserving });
    // Links into the leader's packages go first, so the snapshot and the removal below never reach the leader's files.
    const unlinked = unlinkNodeModules(gitRoot, wtPath);
    const linksRemovedNote = unlinked.removed > 0 ? "; the links to the leader's packages were removed first" : '';
    // Windows follows a junction that a removal reaches, so the copy stays while any link into the leader or unreadable directory remains.
    if (process.platform === 'win32' && unlinked.remaining.length > 0) {
      const error = new Error(`worktree_package_links_remain: not removing ${wtPath}, links into the leader's node_modules, or directories that could not be read, remain (${unlinked.remaining.join(', ')}); remove each listed path with rmdir <path>, never recursively, then retry the team shutdown${linksRemovedNote}`);
      (error as Error & { code?: string }).code = 'worktree_package_links_remain';
      throw error;
    }

    try {
      if (preserving) {
        const snapshot = preserveDirtyWorktree(wtPath, {
          commonDirOf: gitRoot,
          workTreeRoot: true,
          maxBytes: preserveMaxBytesFromEnv(process.env.OMC_PRESERVE_MAX_BYTES),
        });
        if (preserveMode === 'require' && !snapshot.snapshotComplete) {
          const error = new Error(`worktree_preserve_incomplete: not removing ${wtPath}, its snapshot is incomplete (${snapshot.incompleteReasons.join(', ')})`);
          (error as Error & { code?: string }).code = 'worktree_preserve_incomplete';
          throw error;
        }
        // A registration whose directory no longer is a worktree is dropped first, so the directory is removed as a plain one below.
        try {
          execFileSync('git', ['worktree', 'prune'], { cwd: gitRoot, stdio: 'pipe', windowsHide: true });
        } catch { /* ignore */ }
      }

      removeUntrackedHookSettingsLeftover(wtPath);
      const wasRegisteredWorktree = isRegisteredWorktreePath(gitRoot, wtPath);
      try {
        execFileSync('git', preserving ? ['worktree', 'remove', '--force', wtPath] : ['worktree', 'remove', wtPath], {
          cwd: gitRoot,
          stdio: 'pipe',
          windowsHide: true,
        });
      } catch (err) {
        if (wasRegisteredWorktree) {
          const detail = err instanceof Error && err.message ? `: ${err.message}` : '';
          const error = new Error(`worktree_remove_failed: preserving metadata for registered worker worktree at ${wtPath}${detail}`);
          (error as Error & { code?: string }).code = 'worktree_remove_failed';
          throw error;
        }
        // Unregistered/absent stale paths are best-effort cleanup only.
      }

      try {
        execFileSync('git', ['worktree', 'prune'], { cwd: gitRoot, stdio: 'pipe', windowsHide: true });
      } catch { /* ignore */ }

      try {
        execFileSync('git', ['branch', '-D', branch], { cwd: gitRoot, stdio: 'pipe', windowsHide: true });
      } catch { /* branch may not exist */ }

      // If a stale plain directory remains and it is not a registered worktree, remove it
      // only after the shared path guard proves it is an OMC team worktree child.
      if (existsSync(wtPath) && !isRegisteredWorktreePath(gitRoot, wtPath)) {
        validateWorktreeRemovalTarget({
          candidatePath: wtPath,
          expectedRoots: [join(teamOmcRoot(repoRoot), 'team', sanitizeName(teamName), 'worktrees')],
          mainRepoRoots: [repoRoot, gitRoot],
        });
        rmSync(wtPath, { recursive: true, force: true });
      }
    } catch (err) {
      // A rejection after the unlink says so, so the caller knows the copy's package links are already gone.
      if (linksRemovedNote && err instanceof Error) err.message += linksRemovedNote;
      throw err;
    }

    forgetMetadataUnlocked(repoRoot, teamName, workerName);
  });
}

/** List all worktrees for a team. */
export function listTeamWorktrees(
  teamName: string,
  repoRoot: string
): WorktreeInfo[] {
  return readMetadata(repoRoot, teamName);
}


export function inspectTeamWorktreeCleanupSafety(
  teamName: string,
  repoRoot: string,
): TeamWorktreeCleanupSafety {
  const metadata = readMetadataResult(repoRoot, teamName);
  const entries = metadata.entries;
  const backupIssues = listRootAgentsBackupIssues(repoRoot, teamName, entries);
  return {
    hasEvidence: entries.length > 0 || metadata.issues.length > 0 || backupIssues.length > 0,
    entries,
    blockers: [
      ...metadata.issues.map((issue, index) => ({
        workerName: `metadata-${index + 1}`,
        path: issue.path,
        reason: `worktree_metadata_unreadable:${issue.message}`,
      })),
      ...backupIssues.map((issue, index) => ({
        workerName: `agents-backup-${index + 1}`,
        path: issue.path,
        reason: issue.message,
      })),
    ],
  };
}

/** Remove all safe worktrees for a team, preserving dirty worktrees and unmerged commits. */
export function cleanupTeamWorktrees(
  teamName: string,
  repoRoot: string,
  leaderCwd: string = repoRoot,
): CleanupTeamWorktreesResult {
  const safety = inspectTeamWorktreeCleanupSafety(teamName, repoRoot);
  const entries = safety.entries;
  const removed: string[] = [];
  const preserved: Array<{ workerName: string; path: string; reason: string }> = [...safety.blockers];

  if (preserved.length > 0) {
    return { removed, preserved };
  }

  for (const entry of entries) {
    try {
      removeWorkerWorktree(teamName, entry.workerName, repoRoot, leaderCwd);
      removed.push(entry.workerName);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      preserved.push({ workerName: entry.workerName, path: entry.path, reason });
      process.stderr.write(`[omc] warning: preserved worktree ${entry.path}: ${reason}\n`);
    }
  }

  return { removed, preserved };
}
