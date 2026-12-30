/**
 * The lock, the reader and the notice merge that every writer of a worker's inbox.md shares. Kept apart from worker-bootstrap.ts,
 * which loads the agent prompts: monitor.ts and team-ops.ts are loaded by commands that must not read those at start-up.
 */
import { readFile } from 'fs/promises';
import { withProcessIdentityFileLock } from './process-identity-lock.js';

export const INBOX_SECTION_DELIMITER = '\n\n---\n';

const PERSISTENT_INBOX_NOTICE_PREFIXES = [
  '### Rebase conflict: ',
  '### Runtime restart recovery — your branch is mid-rebase',
] as const;

const ONCE_AFTER_RESOLVED_NOTICE_PREFIXES = [
  '## Auto-commit audit: ',
] as const;

/** Appended once a rebase is over. Notices before it are not carried over when the inbox is rewritten. */
export const REBASE_RESOLVED_NOTICE = '### Rebase resolved\n\nThe rebase notices above no longer apply.';

function isPersistentInboxNotice(section: string): boolean {
  const trimmed = section.trimStart();
  return PERSISTENT_INBOX_NOTICE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function isOnceAfterResolvedInboxNotice(section: string): boolean {
  const trimmed = section.trimStart();
  return ONCE_AFTER_RESOLVED_NOTICE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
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
 * carried over once and then retired, and notices already present in
 * `nextContent` are not duplicated.
 */
export function mergeWorkerInboxPreservingNotices(
  existing: string,
  nextContent: string,
): string {
  if (!existing) return nextContent;
  // `appendToInbox` puts a delimiter before every notice, so the first section is never one.
  const appended = existing
    .split(INBOX_SECTION_DELIMITER)
    .slice(1)
    .map((section) => section.trim());
  const resolvedIdx = appended.lastIndexOf(REBASE_RESOLVED_NOTICE);
  const preserved = appended
    .slice(resolvedIdx + 1)
    .filter(
      (section) =>
        isPersistentInboxNotice(section) ||
        (resolvedIdx >= 0 && isOnceAfterResolvedInboxNotice(section)),
    );
  if (preserved.length === 0) return nextContent;

  const additions: string[] = [];
  const seen = new Set<string>();
  for (const notice of preserved) {
    const trimmedNotice = notice.trimEnd();
    if (seen.has(trimmedNotice) || nextContent.includes(trimmedNotice)) continue;
    seen.add(trimmedNotice);
    additions.push(trimmedNotice);
  }
  if (additions.length === 0) return nextContent;
  return `${nextContent.trimEnd()}${INBOX_SECTION_DELIMITER}${additions.join(INBOX_SECTION_DELIMITER)}`;
}
