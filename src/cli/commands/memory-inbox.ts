/**
 * `omc memory inbox`: reviews the memory candidates the capture hook wrote (OMC_MEMORY_CAPTURE=1).
 * Accepting writes through the same guarded paths as the project memory tools and wiki_ingest, so the write
 * guard (OMC_MEMORY_GUARD=1) judges the candidate. Rejecting only removes the row.
 */

import { readInbox, withInboxLock, writeInbox, type InboxRow } from '../../hooks/memory-capture/inbox.js';
import { addDirective } from '../../hooks/project-memory/directive-detector.js';
import { appendCustomNote, customNotesFullAdvice, manualNotesToRemove } from '../../hooks/project-memory/learner.js';
import { resolveSessionMemoryRoot } from '../../hooks/project-memory/root.js';
import { loadProjectMemory, readableMemoryPath, saveProjectMemory, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import { resolvePageFilename } from '../../hooks/wiki/index.js';
import type { CustomNote, ProjectMemory, UserDirective } from '../../hooks/project-memory/types.js';
import { ingestKnowledge } from '../../hooks/wiki/ingest.js';
import { judgeMemoryWrite, settleMemoryWrite, settleWikiWrite } from '../../lib/memory-guard/guard.js';
import { findMemoryItem, inputOf, wikiIdOf } from '../../lib/memory-guard/items.js';

export type InboxKind = 'note' | 'directive' | 'wiki';

/** Where `accept --as` can put a candidate. */
export const INBOX_KINDS: readonly InboxKind[] = ['note', 'directive', 'wiki'];

/** The tag of a wiki page made from a candidate. */
const WIKI_TAG = 'memory-inbox';
/** The longest title of a wiki page made from a candidate, in characters. */
const WIKI_TITLE_CHARS = 80;

export interface MemoryInboxListOptions {
  json?: boolean;
  workingDirectory?: string;
}

export interface MemoryInboxAcceptOptions {
  /** Default: note. */
  as?: InboxKind;
  workingDirectory?: string;
}

export interface MemoryInboxRejectOptions {
  workingDirectory?: string;
}

interface LoggerLike {
  log: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

/** The memory root of a directory, or null after printing why OMC_MEMORY=1 refuses it. */
function rootOf(workingDirectory: string | undefined, logger: LoggerLike): string | null {
  const session = resolveSessionMemoryRoot(workingDirectory ?? process.cwd());
  if (session.ok) return session.root;
  logger.error(`Memory location refused: ${session.reason}`);
  return null;
}

/** Prints the pending candidates. A refused directory prints the reason, returns no rows and exits 1. */
export async function memoryInboxListCommand(
  options: MemoryInboxListOptions,
  logger: LoggerLike = console,
): Promise<InboxRow[]> {
  const root = rootOf(options.workingDirectory, logger);
  if (root === null) {
    process.exitCode = 1;
    return [];
  }
  const rows = readInbox(root);
  if (options.json) {
    logger.log(JSON.stringify(rows, null, 2));
  } else if (rows.length === 0) {
    logger.log('The memory inbox is empty.');
  } else {
    for (const row of rows) logger.log(`${row.id}  ${row.time}  ${row.trigger}  ${row.text}`);
  }
  return rows;
}

/** Removes a candidate from the inbox. Returns the process exit code: 0 on success, 1 when the id is unknown. */
export async function memoryInboxRejectCommand(
  id: string,
  options: MemoryInboxRejectOptions,
  logger: LoggerLike = console,
): Promise<number> {
  const root = rootOf(options.workingDirectory, logger);
  if (root === null) return 1;
  return withInboxLock(root, () => {
    const rows = readInbox(root);
    if (!rows.some(row => row.id === id)) {
      logger.error(`No inbox candidate ${id}.`);
      return 1;
    }
    writeInbox(root, rows.filter(row => row.id !== id));
    logger.log(`Rejected ${id}.`);
    return 0;
  });
}

/**
 * Writes a candidate to project memory or the wiki, then removes it from the inbox. Returns the exit code:
 * 0 on success, 1 for an unknown id, an unknown kind, or a write that failed (the candidate stays in the inbox).
 */
export async function memoryInboxAcceptCommand(
  id: string,
  options: MemoryInboxAcceptOptions,
  logger: LoggerLike = console,
): Promise<number> {
  const kind = options.as ?? 'note';
  if (!INBOX_KINDS.includes(kind)) {
    logger.error(`--as must be one of ${INBOX_KINDS.join(', ')}; got "${kind}".`);
    return 1;
  }
  const root = rootOf(options.workingDirectory, logger);
  if (root === null) return 1;
  return withInboxLock(root, async () => {
    const rows = readInbox(root);
    const row = rows.find(candidate => candidate.id === id);
    if (!row) {
      logger.error(`No inbox candidate ${id}.`);
      return 1;
    }
    try {
      await acceptInto(root, kind, row, logger, options.workingDirectory ?? process.cwd());
    } catch (error) {
      logger.error(`Error accepting ${id}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    writeInbox(root, rows.filter(candidate => candidate.id !== id));
    logger.log(`Accepted ${id} as ${kind}.`);
    return 0;
  });
}

async function acceptInto(root: string, kind: InboxKind, row: InboxRow, logger: LoggerLike, cwd: string): Promise<void> {
  if (kind === 'wiki') return acceptWiki(root, row, logger, cwd);
  if (kind === 'directive') return acceptDirective(root, row, cwd);
  return acceptNote(root, row, cwd);
}

async function requireMemory(root: string): Promise<ProjectMemory> {
  const memory = await loadProjectMemory(root);
  if (!memory) throw new Error('project memory does not exist; run a session first to detect the project environment');
  return memory;
}

async function acceptNote(root: string, row: InboxRow, cwd: string): Promise<void> {
  await withProjectMemoryLock(root, async () => {
    const memory = await requireMemory(root);
    const note: CustomNote = { timestamp: Date.now(), source: 'manual', category: 'inbox', content: row.text };
    const list = Array.isArray(memory.customNotes) ? memory.customNotes : [];
    const notes = appendCustomNote(list, note);
    // Refused before any write: the candidate stays in the inbox, and no manual note is dropped to make room.
    if (notes === null) throw new Error(customNotesFullAdvice(readableMemoryPath(root), manualNotesToRemove(list, note)));
    memory.customNotes = notes;
    const id = `note:${note.timestamp}`;
    const decision = await judgeMemoryWrite(root, root, inputOf(note), memory, id, cwd);
    settleMemoryWrite(root, memory, id, decision);
    // Throws on a failed write, so the candidate stays in the inbox; the publish queue gets the note as on every other save.
    await saveProjectMemory(root, memory, { throwOnError: true });
  });
}

async function acceptDirective(root: string, row: InboxRow, cwd: string): Promise<void> {
  await withProjectMemoryLock(root, async () => {
    const memory = await requireMemory(root);
    const directive: UserDirective = {
      timestamp: Date.now(),
      directive: row.text,
      context: 'memory inbox',
      source: 'explicit',
      priority: 'normal',
    };
    memory.userDirectives = addDirective(memory.userDirectives, directive);
    // addDirective drops the new directive when 20 higher-priority ones are kept: the candidate then stays in the inbox.
    // A duplicate of an active directive is already there, so it counts as accepted.
    const wanted = directive.directive.toLowerCase();
    if (!memory.userDirectives.some(listed => listed.directive.toLowerCase() === wanted)) {
      throw new Error('the directive list is full (20 directives); remove one with `omc memory directives remove <id>`');
    }
    // A duplicate directive is not added, so there is nothing to judge then (as project_memory_add_directive does).
    const id = `directive:${directive.timestamp}`;
    const stored = findMemoryItem(memory, id);
    const decision = stored ? await judgeMemoryWrite(root, root, inputOf(stored), memory, id, cwd) : null;
    settleMemoryWrite(root, memory, id, decision);
    await saveProjectMemory(root, memory, { throwOnError: true });
  });
}

async function acceptWiki(root: string, row: InboxRow, logger: LoggerLike, cwd: string): Promise<void> {
  const title = row.text.slice(0, WIKI_TITLE_CHARS);
  const tags = [WIKI_TAG];
  // As in wiki_ingest: the page this write updates is not compared with the text written into it.
  const decision = await judgeMemoryWrite(
    root,
    root,
    { kind: 'wiki', title, text: row.text, tags, category: 'reference' },
    undefined,
    wikiIdOf(resolvePageFilename(root, title)),
    cwd,
  );
  const result = ingestKnowledge(root, { title, content: row.text, tags, category: 'reference', sources: [row.session] });
  if (result.warning) logger.error(`Warning: ${result.updated[0]}: ${result.warning}`);
  // The page is written at this point. A failure to save its guard flag must not keep the row: a retry would append the text again.
  try {
    await settleWikiWrite(root, root, result.created[0] ?? result.updated[0], decision);
  } catch (error) {
    logger.error(`Warning: the page for ${row.id} was written, but its memory guard flag was not saved: ${error instanceof Error ? error.message : String(error)}`);
  }
}
