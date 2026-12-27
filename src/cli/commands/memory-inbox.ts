/**
 * `omc memory inbox`: reviews the memory candidates the capture hook wrote (OMC_MEMORY_CAPTURE=1).
 * Accepting writes through the same guarded paths as the project memory tools and wiki_ingest, so the write
 * guard (OMC_MEMORY_GUARD=1) judges the candidate. Rejecting only removes the row.
 */

import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readInbox, withInboxLock, writeInbox, type InboxRow } from '../../hooks/memory-capture/inbox.js';
import { addDirective } from '../../hooks/project-memory/directive-detector.js';
import { resolveAnchoredProjectMemoryRoot } from '../../hooks/project-memory/root.js';
import { getMemoryPath, loadProjectMemory, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import { atomicWriteJson } from '../../lib/atomic-write.js';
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

function rootOf(workingDirectory: string | undefined): string {
  return resolveAnchoredProjectMemoryRoot(workingDirectory ?? process.cwd());
}

/** Prints the pending candidates. */
export async function memoryInboxListCommand(
  options: MemoryInboxListOptions,
  logger: LoggerLike = console,
): Promise<InboxRow[]> {
  const rows = readInbox(rootOf(options.workingDirectory));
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
  const root = rootOf(options.workingDirectory);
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
  const root = rootOf(options.workingDirectory);
  return withInboxLock(root, async () => {
    const rows = readInbox(root);
    const row = rows.find(candidate => candidate.id === id);
    if (!row) {
      logger.error(`No inbox candidate ${id}.`);
      return 1;
    }
    try {
      await acceptInto(root, kind, row, logger);
    } catch (error) {
      logger.error(`Error accepting ${id}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    writeInbox(root, rows.filter(candidate => candidate.id !== id));
    logger.log(`Accepted ${id} as ${kind}.`);
    return 0;
  });
}

async function acceptInto(root: string, kind: InboxKind, row: InboxRow, logger: LoggerLike): Promise<void> {
  if (kind === 'wiki') return acceptWiki(root, row, logger);
  if (kind === 'directive') return acceptDirective(root, row);
  return acceptNote(root, row);
}

async function requireMemory(root: string): Promise<ProjectMemory> {
  const memory = await loadProjectMemory(root);
  if (!memory) throw new Error('project memory does not exist; run a session first to detect the project environment');
  return memory;
}

/**
 * Writes project memory and throws when the file cannot be written. saveProjectMemory only logs such an error, and an
 * accept must then keep its candidate in the inbox. The path and the format are those of saveProjectMemory.
 */
async function persistMemory(root: string, memory: ProjectMemory): Promise<void> {
  await mkdir(dirname(getMemoryPath(root)), { recursive: true });
  await atomicWriteJson(getMemoryPath(root), memory);
}

async function acceptNote(root: string, row: InboxRow): Promise<void> {
  await withProjectMemoryLock(root, async () => {
    const memory = await requireMemory(root);
    const note: CustomNote = { timestamp: Date.now(), source: 'manual', category: 'inbox', content: row.text };
    memory.customNotes = [...(Array.isArray(memory.customNotes) ? memory.customNotes : []), note].slice(-20);
    const id = `note:${note.timestamp}`;
    const decision = await judgeMemoryWrite(root, root, inputOf(note), memory, id);
    settleMemoryWrite(root, memory, id, decision);
    await persistMemory(root, memory);
  });
}

async function acceptDirective(root: string, row: InboxRow): Promise<void> {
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
    const decision = stored ? await judgeMemoryWrite(root, root, inputOf(stored), memory, id) : null;
    settleMemoryWrite(root, memory, id, decision);
    await persistMemory(root, memory);
  });
}

async function acceptWiki(root: string, row: InboxRow, logger: LoggerLike): Promise<void> {
  const title = row.text.slice(0, WIKI_TITLE_CHARS);
  const tags = [WIKI_TAG];
  // As in wiki_ingest: the page this write updates is not compared with the text written into it.
  const decision = await judgeMemoryWrite(
    root,
    root,
    { kind: 'wiki', title, text: row.text, tags, category: 'reference' },
    undefined,
    wikiIdOf(resolvePageFilename(root, title)),
  );
  const result = ingestKnowledge(root, { title, content: row.text, tags, category: 'reference', sources: [row.session] });
  // The page is written at this point. A failure to save its guard flag must not keep the row: a retry would append the text again.
  try {
    await settleWikiWrite(root, root, result.created[0] ?? result.updated[0], decision);
  } catch (error) {
    logger.error(`Warning: the page for ${row.id} was written, but its memory guard flag was not saved: ${error instanceof Error ? error.message : String(error)}`);
  }
}
