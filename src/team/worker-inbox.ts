/**
 * The lock, the reader and the notice merge that every writer of a worker's inbox.md shares. Kept apart from worker-bootstrap.ts,
 * which loads the agent prompts: monitor.ts and team-ops.ts are loaded by commands that must not read those at start-up.
 */
import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'fs/promises';
import { join, resolve } from 'node:path';
import { withProcessIdentityFileLock } from './process-identity-lock.js';
import { absPath, TeamPaths, teamOmcRoot } from './state-paths.js';
import { sanitizeName } from './team-name.js';

export const INBOX_SECTION_DELIMITER = '\n\n---\n';

const PERSISTENT_INBOX_NOTICE_PREFIXES = [
  '### Rebase conflict: ',
  '### Runtime restart recovery — your branch is mid-rebase',
] as const;

const ONCE_AFTER_RESOLVED_NOTICE_PREFIXES = [
  '## Auto-commit audit: ',
] as const;

/** Appended once a rebase is over. Rebase notices before the last one are not carried over when the inbox is rewritten; audits after the first one still are. */
export const REBASE_RESOLVED_NOTICE = '### Rebase resolved\n\nThe rebase notices above no longer apply.';

/** Ends an audit that a rewrite carried over, so the next assignment drops it whatever other notices the inbox has by then. */
export const CARRIED_AUDIT_MARK = '<!-- omc: carried over once -->';

/** A section without the mark that ends a carried audit: the mark is not part of the notice's text. */
function withoutCarriedMark(section: string): string {
  const trimmed = section.trimEnd();
  return trimmed.endsWith(CARRIED_AUDIT_MARK) ? trimmed.slice(0, -CARRIED_AUDIT_MARK.length).trimEnd() : trimmed;
}

function isPersistentInboxNotice(section: string): boolean {
  const trimmed = section.trimStart();
  return PERSISTENT_INBOX_NOTICE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function isOnceAfterResolvedInboxNotice(section: string): boolean {
  const trimmed = section.trimStart();
  return ONCE_AFTER_RESOLVED_NOTICE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export interface WorkerInboxMergeContext {
  cwd: string;
  teamName: string;
  workerName: string;
}

/**
 * Every worktree path saved for the worker. A legacy team's config and manifest can
 * disagree, and the runtime may pick either row, so all of them count. The runtime
 * ignores the manifest once the config has a `state_revision`, even if that names no path.
 * Undefined when a file exists but cannot be read, or when no team file is readable at all: nothing then names the
 * worktree. An empty list means a readable file lists no worktree for the worker.
 */
function configuredWorkerWorktreePaths(context: WorkerInboxMergeContext): string[] | undefined {
  const paths = new Set<string>();
  let readAny = false;
  for (const relativePath of [TeamPaths.config(context.teamName), TeamPaths.manifest(context.teamName)]) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(absPath(context.cwd, relativePath), 'utf-8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      readAny = true;
      const revisioned = Object.hasOwn(parsed, 'state_revision');
      const workers = (parsed as { workers?: unknown }).workers;
      if (!Array.isArray(workers)) {
        if (revisioned) break;
        continue;
      }
      for (const worker of workers) {
        if (!worker || typeof worker !== 'object') continue;
        const entry = worker as { name?: unknown; worktree_path?: unknown };
        if (typeof entry.name === 'string' && entry.name.trim() === context.workerName
          && typeof entry.worktree_path === 'string' && entry.worktree_path.trim().length > 0) {
          paths.add(entry.worktree_path);
        }
      }
      if (revisioned) break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
  }
  return readAny ? [...paths] : undefined;
}

/** The worker worktree's Git directory, following a linked worktree's `.git` pointer file. */
function resolveWorktreeGitDir(worktreePath: string): string | undefined {
  const dotGit = join(worktreePath, '.git');
  let stat;
  try {
    stat = statSync(dotGit);
  } catch {
    return undefined;
  }
  if (stat.isDirectory()) return dotGit;
  if (!stat.isFile()) return undefined;
  try {
    const pointer = readFileSync(dotGit, 'utf-8');
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
    return match ? resolve(worktreePath, match[1]!) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a path exists. Undefined for every error that is not proof of its absence. */
function pathExists(path: string): boolean | undefined {
  try {
    statSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : undefined;
  }
}

/** Undefined when the worktree cannot be inspected. A worktree directory that no longer exists holds no rebase. */
function worktreeRebaseActive(worktreePath: string): boolean | undefined {
  let entry;
  try {
    entry = statSync(worktreePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : undefined;
  }
  if (!entry.isDirectory()) return undefined;
  const gitDir = resolveWorktreeGitDir(worktreePath);
  // Without the Git directory itself, missing rebase files prove nothing.
  if (!gitDir || pathExists(gitDir) !== true) return undefined;
  // git am uses rebase-apply too, but without the rebasing marker.
  const states = [pathExists(join(gitDir, 'rebase-merge')), pathExists(join(gitDir, 'rebase-apply', 'rebasing'))];
  return anyActive(states);
}

function anyActive(states: Array<boolean | undefined>): boolean | undefined {
  if (states.includes(true)) return true;
  return states.includes(undefined) ? undefined : false;
}

/** Undefined when the team files or a worktree of the worker cannot be inspected, so callers preserve notices until they can verify them. */
function workerRebaseActive(context: WorkerInboxMergeContext | undefined): boolean | undefined {
  if (!context) return undefined;
  let worktreePaths = configuredWorkerWorktreePaths(context);
  if (!worktreePaths) return undefined;
  if (worktreePaths.length === 0) {
    try {
      worktreePaths = [join(teamOmcRoot(context.cwd), 'team', sanitizeName(context.teamName), 'worktrees', sanitizeName(context.workerName))];
    } catch {
      return undefined;
    }
  }
  return anyActive(worktreePaths.map(worktreeRebaseActive));
}

/** True when the inbox already is this content plus notices: recovery writes the same assignment twice before the worker reads it. */
function isSameDelivery(existing: string, nextContent: string): boolean {
  const start = `${nextContent.trimEnd()}${INBOX_SECTION_DELIMITER}`;
  return existing.startsWith(start) && existing.slice(start.length).split(INBOX_SECTION_DELIMITER)
    .every((section) => isPersistentInboxNotice(section) || isOnceAfterResolvedInboxNotice(section));
}

export function workerInboxLockPath(inboxPath: string): string {
  return `${inboxPath}.lock`;
}

export async function withWorkerInboxLock<T>(
  inboxPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withProcessIdentityFileLock(workerInboxLockPath(inboxPath), fn);
}

/**
 * Read an existing worker inbox file, returning an empty string if missing.
 */
export async function readExistingInbox(inboxPath: string): Promise<string> {
  try {
    return await readFile(inboxPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

/**
 * Carry over merge-orchestrator notices appended via `appendToInbox` when a
 * caller replaces a worker's `inbox.md`. Ordinary assignment sections and
 * notices of a finished rebase are dropped, one-shot post-rebase audits are
 * carried over to one new assignment and then retired, and notices already present in
 * `nextContent` are not duplicated. An inbox written before the resolution
 * marker existed is reconciled against the worker's current Git rebase state so
 * a stale conflict or restart notice is not carried forward, while a legacy
 * audit that accompanied it is still delivered once.
 */
export function mergeWorkerInboxPreservingNotices(
  existing: string,
  nextContent: string,
  context?: WorkerInboxMergeContext,
): string {
  if (!existing) return nextContent;
  // `appendToInbox` puts a delimiter before every notice, so the first section is never one.
  const appended = existing
    .split(INBOX_SECTION_DELIMITER)
    .slice(1)
    .map((section) => section.trim());
  // The last marker retires every rebase notice before it. Audits are retired only by their own mark, so they count from the first marker on.
  const firstResolvedIdx = appended.indexOf(REBASE_RESOLVED_NOTICE);
  const lastResolvedIdx = appended.lastIndexOf(REBASE_RESOLVED_NOTICE);
  const legacyInbox = lastResolvedIdx < 0;
  const hasLegacyRebaseNotice = legacyInbox && appended.some((section) => isPersistentInboxNotice(section));
  const legacyRebaseActive = hasLegacyRebaseNotice ? workerRebaseActive(context) : undefined;
  const sameDelivery = isSameDelivery(existing, nextContent);
  const preserved = appended.filter((section, index) => {
    if (isPersistentInboxNotice(section)) {
      return index > lastResolvedIdx && (!legacyInbox || legacyRebaseActive !== false);
    }
    if (isOnceAfterResolvedInboxNotice(section)) {
      if (index <= firstResolvedIdx) return false;
      return section.endsWith(CARRIED_AUDIT_MARK) ? sameDelivery : true;
    }
    return false;
  });
  if (preserved.length === 0) return nextContent;

  const additions: string[] = [];
  // Only a delimited section is still a notice for the next rewrite, so other copies in the new content do not count.
  const seen = nextContent.split(INBOX_SECTION_DELIMITER).slice(1).map((section) => section.trim());
  for (const notice of preserved) {
    const trimmedNotice = notice.trimEnd();
    const bare = withoutCarriedMark(trimmedNotice);
    // A section that starts with the notice already carries it, even when more text follows in that section.
    if (seen.some((section) => section.startsWith(bare))) continue;
    seen.push(bare);
    const unmarkedAudit = isOnceAfterResolvedInboxNotice(trimmedNotice) && !trimmedNotice.endsWith(CARRIED_AUDIT_MARK);
    additions.push(unmarkedAudit ? `${trimmedNotice}\n\n${CARRIED_AUDIT_MARK}` : trimmedNotice);
  }
  if (additions.length === 0) return nextContent;
  return `${nextContent.trimEnd()}${INBOX_SECTION_DELIMITER}${additions.join(INBOX_SECTION_DELIMITER)}`;
}
