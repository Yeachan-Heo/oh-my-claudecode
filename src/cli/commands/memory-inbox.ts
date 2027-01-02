/**
 * `omc memory inbox`: reviews the memory candidates the capture hook wrote (OMC_MEMORY_CAPTURE=1).
 * Accepting writes through the same guarded paths as the project memory tools and wiki_ingest, so the write
 * guard (OMC_MEMORY_GUARD=1) judges the candidate. Rejecting only removes the row.
 * With OMC_MEMORY=1 an accept is also the user's consent: the stored item is approved, and an accept without a kind makes a wiki page.
 * A wiki page that already had text the user has not approved is not approved by an accept: the approval covers the whole page.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { readInbox, withInboxLock, writeInbox, type InboxRow } from '../../hooks/memory-capture/inbox.js';
import { addDirective } from '../../hooks/project-memory/directive-detector.js';
import { appendCustomNote, customNotesFullAdvice, manualNotesToRemove } from '../../hooks/project-memory/learner.js';
import { resolveSessionMemoryRoot } from '../../hooks/project-memory/root.js';
import { getMemoryPath, loadProjectMemory, readableMemoryPath, saveProjectMemory, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import { resolvePageFilename } from '../../hooks/wiki/index.js';
import { sha256Hex } from '../../hooks/wiki/history.js';
import { getWikiDir, pageFileExists } from '../../hooks/wiki/storage.js';
import type { CustomNote, ProjectMemory, UserDirective } from '../../hooks/project-memory/types.js';
import { ingestKnowledge } from '../../hooks/wiki/ingest.js';
import { approvableOf, type Approvable } from '../../features/memory/approvable.js';
import { approveEntries, isApproved } from '../../features/memory/approvals.js';
import { memoryWriteRefusal } from '../../features/memory/write-gate.js';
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
  /** Default: a wiki page with OMC_MEMORY=1, a note without it. */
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

/** The consent of an accepted candidate: approved, or why it is not: the page needs a review first, or the approval store refused it. */
interface Consent {
  approved: boolean;
  /** Names the command that approves the page, when the page had text that was not approved before the accept. */
  hint?: string;
  approvalError?: string;
}

/** Where an accept stored the candidate, and its consent: null without OMC_MEMORY=1, where an accept only stores. */
interface Accepted {
  place: string;
  consent: Consent | null;
}

/** The memory root of a directory, or null after printing why OMC_MEMORY=1 refuses it. */
function rootOf(workingDirectory: string | undefined, logger: LoggerLike): string | null {
  const session = resolveSessionMemoryRoot(workingDirectory ?? process.cwd());
  if (session.ok) return session.root;
  logger.error(`Memory location refused: ${session.reason}`);
  return null;
}

/** The kind an accept without --as takes: a wiki page with OMC_MEMORY=1, where the page is approved, else a note. */
function defaultKindOf(): InboxKind {
  return memorySwitch('memory', process.env) ? 'wiki' : 'note';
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
 * 0 on success, 1 for an unknown id, an unknown kind, a refused write (off-record session), or a write that failed (the candidate
 * stays in the inbox). An approval the store refuses after the write is reported, and the candidate still leaves the inbox.
 */
export async function memoryInboxAcceptCommand(
  id: string,
  options: MemoryInboxAcceptOptions,
  logger: LoggerLike = console,
): Promise<number> {
  const kind = options.as ?? defaultKindOf();
  if (!INBOX_KINDS.includes(kind)) {
    logger.error(`--as must be one of ${INBOX_KINDS.join(', ')}; got "${kind}".`);
    return 1;
  }
  const root = rootOf(options.workingDirectory, logger);
  if (root === null) return 1;
  const refusal = memoryWriteRefusal();
  if (refusal !== null) {
    logger.error(refusal);
    return 1;
  }
  return withInboxLock(root, async () => {
    const rows = readInbox(root);
    const row = rows.find(candidate => candidate.id === id);
    if (!row) {
      logger.error(`No inbox candidate ${id}.`);
      return 1;
    }
    let accepted: Accepted;
    try {
      accepted = await acceptInto(root, kind, row, logger, options.workingDirectory ?? process.cwd());
    } catch (error) {
      logger.error(`Error accepting ${id}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    writeInbox(root, rows.filter(candidate => candidate.id !== id));
    return reportAccepted(id, kind, accepted, logger);
  });
}

/** Says where a candidate went and whether it is approved. Without OMC_MEMORY=1 the line is the one it always was. */
function reportAccepted(id: string, kind: InboxKind, accepted: Accepted, logger: LoggerLike): number {
  if (accepted.consent === null) {
    logger.log(`Accepted ${id} as ${kind}.`);
    return 0;
  }
  const hint = accepted.consent.hint === undefined ? '' : ` ${accepted.consent.hint}`;
  logger.log(`Accepted ${id} as ${kind} in ${accepted.place}. Approved: ${accepted.consent.approved ? 'yes' : 'no'}.${hint}`);
  if (accepted.consent.approvalError !== undefined) {
    logger.error(`Warning: ${id} was written to ${accepted.place}, but its approval was not saved: ${accepted.consent.approvalError}`);
  }
  return 0;
}

/**
 * Approves the item an accept stored, when OMC_MEMORY=1: accepting a candidate is the user's consent. The item is stored already, so a
 * failure is returned, not thrown: the candidate leaves the inbox either way, and a retry would store its text again.
 */
function approveStored(root: string, approvable: () => Approvable): Consent | null {
  if (!memorySwitch('memory', process.env)) return null;
  try {
    approveEntries(root, [approvable()]);
    return { approved: true };
  } catch (error) {
    return { approved: false, approvalError: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The consent of a wiki page an accept wrote, when OMC_MEMORY=1. A new page holds the candidate alone, so it is approved. An existing
 * page is approved only when the text it had before this write was approved: the approval covers the whole page, and the candidate is
 * not the only text in it.
 */
function pageConsent(root: string, file: string, priorSha256: string | null): Consent | null {
  if (!memorySwitch('memory', process.env)) return null;
  let priorApproved: boolean;
  try {
    priorApproved = priorSha256 === null || isApproved(root, file, priorSha256);
  } catch (error) {
    return { approved: false, approvalError: error instanceof Error ? error.message : String(error) };
  }
  if (!priorApproved) {
    return {
      approved: false,
      hint: `The page had text that was not approved before this accept; review the page and approve it with \`omc memory approve ${file}\`.`,
    };
  }
  return approveStored(root, () => approvableOf({
    kind: 'page',
    filename: file,
    fileSha256: sha256Hex(readFileSync(join(getWikiDir(root), file))),
  }));
}

async function acceptInto(root: string, kind: InboxKind, row: InboxRow, logger: LoggerLike, cwd: string): Promise<Accepted> {
  if (kind === 'wiki') return acceptWiki(root, row, logger, cwd);
  if (kind === 'directive') return acceptDirective(root, row, cwd);
  return acceptNote(root, row, cwd);
}

async function requireMemory(root: string): Promise<ProjectMemory> {
  const memory = await loadProjectMemory(root);
  if (!memory) throw new Error('project memory does not exist; run a session first to detect the project environment');
  return memory;
}

async function acceptNote(root: string, row: InboxRow, cwd: string): Promise<Accepted> {
  const stored = await withProjectMemoryLock(root, async () => {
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
    return note;
  });
  return { place: getMemoryPath(root), consent: approveStored(root, () => approvableOf({ kind: 'note', note: stored })) };
}

async function acceptDirective(root: string, row: InboxRow, cwd: string): Promise<Accepted> {
  const kept = await withProjectMemoryLock(root, async () => {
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
    // A duplicate of an active directive is already there, so it counts as accepted, and that directive is the one approved.
    const wanted = directive.directive.toLowerCase();
    const listed = memory.userDirectives.find(item => item.directive.toLowerCase() === wanted);
    if (!listed) {
      throw new Error('the directive list is full (20 directives); remove one with `omc memory directives remove <id>`');
    }
    // A duplicate directive is not added, so there is nothing to judge then (as project_memory_add_directive does).
    const id = `directive:${directive.timestamp}`;
    const stored = findMemoryItem(memory, id);
    const decision = stored ? await judgeMemoryWrite(root, root, inputOf(stored), memory, id, cwd) : null;
    settleMemoryWrite(root, memory, id, decision);
    await saveProjectMemory(root, memory, { throwOnError: true });
    return listed;
  });
  return { place: getMemoryPath(root), consent: approveStored(root, () => approvableOf({ kind: 'directive', directive: kept })) };
}

async function acceptWiki(root: string, row: InboxRow, logger: LoggerLike, cwd: string): Promise<Accepted> {
  const title = row.text.slice(0, WIKI_TITLE_CHARS);
  const tags = [WIKI_TAG];
  const filename = resolvePageFilename(root, title);
  // As in wiki_ingest: the page this write updates is not compared with the text written into it.
  const decision = await judgeMemoryWrite(
    root,
    root,
    { kind: 'wiki', title, text: row.text, tags, category: 'reference' },
    undefined,
    wikiIdOf(filename),
    cwd,
  );
  // The bytes of the page before this write, read only when they can decide the consent (OMC_MEMORY=1 and an existing page).
  const priorSha256 = memorySwitch('memory', process.env) && pageFileExists(root, filename)
    ? sha256Hex(readFileSync(join(getWikiDir(root), filename)))
    : null;
  const result = ingestKnowledge(root, { title, content: row.text, tags, category: 'reference', sources: [row.session] });
  if (result.warning) logger.error(`Warning: ${result.updated[0]}: ${result.warning}`);
  const file = result.created[0] ?? result.updated[0];
  // The page is written at this point. A failure to save its guard flag must not keep the row: a retry would append the text again.
  try {
    await settleWikiWrite(root, root, file, decision);
  } catch (error) {
    logger.error(`Warning: the page for ${row.id} was written, but its memory guard flag was not saved: ${error instanceof Error ? error.message : String(error)}`);
  }
  // The page is approved by the bytes it has now: a change made after this write ends the approval, as for any page.
  return { place: join(getWikiDir(root), file), consent: pageConsent(root, file, priorSha256) };
}
