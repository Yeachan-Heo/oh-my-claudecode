/**
 * `omc memory consolidate`: moves the manual notes of the project memory into wiki pages. A run has these stages, and each one
 * leaves the disk in a state that the next run finishes without a duplicate:
 *   preview    lists the manual notes that would move. Writes nothing.
 *   snapshot   stores the preview in state/consolidate/<run>.json. The apply names the run, and each note must still read as it did.
 *   write      creates the page with the text of the note and the source moved-note:<id>, or restates a withdrawn page.
 *   check      reads the page back: it must hold the same text, be active, and name the note.
 *   approve    gives the page the approval of the note, only when the note is approved for this very text.
 *   mark       records the page on the note (CustomNote.moved). Only now is the note left out of the index.
 * Undo runs in the reverse order: it unmarks the notes first and withdraws the pages second. An interrupted undo therefore leaves the
 * note in the index, possibly beside its page, and never without it. No stage removes a note from project-memory.json.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256Hex } from '../../hooks/wiki/history.js';
import { runWikiLifecycle } from '../../hooks/wiki/lifecycle.js';
import { noteId } from '../../hooks/project-memory/note-id.js';
import { getMemoryPath, loadProjectMemory, saveProjectMemory, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import type { CustomNote, ProjectMemory } from '../../hooks/project-memory/types.js';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { approvableOf } from './approvable.js';
import { approveEntry, isApproved } from './approvals.js';
import { createEntry, listEntries, readEntry, type EntryRecord } from './entries.js';

export type ConsolidateStage = 'snapshot' | 'write' | 'check' | 'approve' | 'mark' | 'unmark' | 'withdraw';

/** Called after each stage, with the note it concerns when there is one. A caller may make it throw to stop a run at that stage. */
export type ConsolidateStageHook = (stage: ConsolidateStage, noteId?: string) => void;

export interface ConsolidateCandidate {
  noteId: string;
  sha256: string;
  title: string;
  /** True when the note is approved for its text; its page then takes the approval. */
  approved: boolean;
}

export interface ConsolidateSnapshot {
  schemaVersion: 1;
  runId: string;
  createdAt: string;
  items: Array<{ noteId: string; sha256: string }>;
}

export type ConsolidateOutcome =
  | { kind: 'moved'; noteId: string; page: string; created: boolean; approved: boolean }
  | { kind: 'already'; noteId: string }
  | { kind: 'changed'; noteId: string }
  | { kind: 'conflict'; noteId: string; reason: string };

export interface ConsolidateReport {
  runId: string;
  outcomes: ConsolidateOutcome[];
}

export interface ConsolidateUndoReport {
  runId: string;
  /** Notes whose mark was removed */
  unmarked: number;
  /** Pages that were active and are withdrawn now */
  withdrawn: string[];
  /** Notes left with their pages, and why: a page or the note changed after the move */
  kept: Array<{ noteId: string; reason: string }>;
}

const RUN_ID = /^[A-Za-z0-9-]{1,64}$/;
const TITLE_MAX = 80;
const MOVE_REASON = 'moved from a project note by omc memory consolidate';
const UNDO_REASON = 'withdrawn by omc memory consolidate --undo';

const lf = (text: string): string => text.replace(/\r\n/g, '\n');

/** The snapshot folder of a project: next to its project memory file. */
function snapshotDirOf(root: string): string {
  return join(dirname(getMemoryPath(root)), 'state', 'consolidate');
}

function snapshotPathOf(root: string, runId: string): string {
  return join(snapshotDirOf(root), `${runId}.json`);
}

/** A note is marked while its text is the text that was moved; an edit makes the mark stale, so the note is shown again. */
function isMarked(note: CustomNote): boolean {
  return note.moved !== undefined && note.moved.sha256 === sha256Hex(note.content);
}

function isCandidate(note: CustomNote): boolean {
  return note.source === 'manual' && note.conflicted !== true && note.content.trim() !== '' && !isMarked(note);
}

/** The first line with text of the note, at most TITLE_MAX characters; the category when the line is empty. */
function titleOf(note: CustomNote): string {
  const line = note.content.split(/\r?\n/).map(part => part.trim()).find(part => part !== '') ?? note.category;
  return line.slice(0, TITLE_MAX);
}

/** The page text createEntry writes for a title and a body, with LF line endings as the page reads back. */
function pageTextOf(title: string, body: string): string {
  return lf(`\n# ${title}\n\n${body}\n`);
}

/**
 * The request id of a lifecycle operation of one note in one run, on one revision of its page: a repeat of the same step on the same
 * page names the same request, and a later step on that page, after its revision moved, names another one.
 */
function requestIdOf(prefix: string, runId: string, id: string, page: EntryRecord): string {
  return `${prefix}-${runId}-${sha256Hex(`${id}\n${page.id}\n${page.revision}`).slice(0, 12)}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The manual notes that a run would move, with the approval each one carries. Writes nothing. */
export async function previewConsolidation(root: string): Promise<ConsolidateCandidate[]> {
  const memory = await loadProjectMemory(root);
  if (!memory) return [];
  return memory.customNotes.filter(isCandidate).map(note => {
    const approvable = approvableOf({ kind: 'note', note });
    return {
      noteId: approvable.entryId,
      sha256: approvable.sha256,
      title: titleOf(note),
      approved: isApproved(root, approvable.entryId, approvable.sha256),
    };
  });
}

/** Stores the candidates of a preview under a new run id, before any page is written. Returns the run id. */
export async function takeConsolidationSnapshot(
  root: string,
  candidates: readonly ConsolidateCandidate[],
  onStage?: ConsolidateStageHook,
): Promise<string> {
  const runId = randomUUID();
  const snapshot: ConsolidateSnapshot = {
    schemaVersion: 1,
    runId,
    createdAt: new Date().toISOString(),
    items: candidates.map(({ noteId: id, sha256 }) => ({ noteId: id, sha256 })),
  };
  mkdirSync(snapshotDirOf(root), { recursive: true });
  atomicWriteJsonSync(snapshotPathOf(root, runId), snapshot);
  onStage?.('snapshot');
  return runId;
}

function isSnapshot(value: unknown): value is ConsolidateSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<ConsolidateSnapshot>;
  return record.schemaVersion === 1 && typeof record.runId === 'string' && Array.isArray(record.items) &&
    record.items.every(item => typeof item?.noteId === 'string' && typeof item?.sha256 === 'string');
}

function readSnapshot(root: string, runId: string): ConsolidateSnapshot {
  if (!RUN_ID.test(runId)) throw new Error(`consolidate: not a run id: ${runId}`);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(snapshotPathOf(root, runId), 'utf-8'));
  } catch {
    throw new Error(`consolidate: no snapshot for run ${runId}; run the preview first`);
  }
  if (!isSnapshot(value) || value.runId !== runId) throw new Error(`consolidate: the snapshot of run ${runId} is damaged`);
  return value;
}

/** Sets the mark of a note under the project memory lock. False when the note is not there any more. */
async function markNote(root: string, id: string, moved: { page: string; sha256: string }): Promise<boolean> {
  return withProjectMemoryLock(root, async () => {
    const memory = await loadProjectMemory(root);
    const note = memory?.customNotes.find(candidate => noteId(candidate) === id);
    if (!memory || !note) return false;
    note.moved = moved;
    await saveProjectMemory(root, memory, { throwOnError: true });
    return true;
  });
}

/** Why the pages of a note cannot be withdrawn: one is no longer active, or one does not hold the text of the note. Null when they can. */
function undoBlockOf(note: CustomNote, pages: readonly EntryRecord[]): string | null {
  const expected = pageTextOf(titleOf(note), note.content);
  for (const page of pages) {
    if (page.lifecycle === 'withdrawn') continue;
    if (page.lifecycle !== 'active') return `the page ${page.id} is ${page.lifecycle}`;
    if (lf(page.content) !== expected) return `the page ${page.id} holds other text than the note`;
  }
  return null;
}

/** Removes the mark of the notes with these ids. Returns how many notes were unmarked. */
async function unmarkNotes(root: string, ids: ReadonlySet<string>): Promise<number> {
  if (ids.size === 0) return 0;
  return withProjectMemoryLock(root, async (): Promise<number> => {
    const memory: ProjectMemory | null = await loadProjectMemory(root);
    if (!memory) return 0;
    let count = 0;
    for (const note of memory.customNotes) {
      if (note.moved !== undefined && ids.has(noteId(note))) {
        delete note.moved;
        count += 1;
      }
    }
    if (count > 0) await saveProjectMemory(root, memory, { throwOnError: true });
    return count;
  });
}

/**
 * Moves one note of a snapshot. Every step checks what is on disk before it acts, so a run that stopped at any stage is finished by
 * the next run: an existing page is reused, never written twice. Errors of a write or a check are conflicts of this note; an error of
 * the stage hook or of the project memory file is not, and it stops the run.
 */
async function moveNote(
  root: string,
  runId: string,
  item: { noteId: string; sha256: string },
  onStage: ConsolidateStageHook | undefined,
): Promise<ConsolidateOutcome> {
  const memory = await loadProjectMemory(root);
  const note = memory?.customNotes.find(candidate => noteId(candidate) === item.noteId);
  if (note === undefined || approvableOf({ kind: 'note', note }).sha256 !== item.sha256) {
    return { kind: 'changed', noteId: item.noteId };
  }
  if (isMarked(note)) return { kind: 'already', noteId: item.noteId };

  const expected = pageTextOf(titleOf(note), note.content);
  const found = listEntries(root).filter(entry => entry.movedFromNote === item.noteId);
  if (found.length > 1) return { kind: 'conflict', noteId: item.noteId, reason: 'more than one page holds this note' };

  let page: EntryRecord | undefined = found[0];
  let created = false;
  if (page !== undefined) {
    if (lf(page.content) !== expected) {
      return { kind: 'conflict', noteId: item.noteId, reason: `the page ${page.id} holds other text` };
    }
    if (page.lifecycle === 'withdrawn') {
      try {
        runWikiLifecycle(root, {
          action: 'restate',
          page: page.id,
          state: { kind: 'active' },
          expectedRevision: page.revision,
          requestId: requestIdOf('consolidate', runId, item.noteId, page),
          reason: MOVE_REASON,
        });
      } catch (error) {
        return { kind: 'conflict', noteId: item.noteId, reason: errorText(error) };
      }
    } else if (page.lifecycle !== 'active') {
      return { kind: 'conflict', noteId: item.noteId, reason: `the page ${page.id} is ${page.lifecycle}` };
    }
  } else {
    try {
      const ref = createEntry(root, { title: titleOf(note), body: note.content, movedFromNote: item.noteId });
      page = readEntry(root, ref.id) ?? undefined;
      created = true;
    } catch (error) {
      return { kind: 'conflict', noteId: item.noteId, reason: errorText(error) };
    }
  }
  onStage?.('write', item.noteId);

  const stored = page === undefined ? null : readEntry(root, page.id);
  if (stored === null || lf(stored.content) !== expected || stored.lifecycle !== 'active' || stored.movedFromNote !== item.noteId) {
    return { kind: 'conflict', noteId: item.noteId, reason: 'the page does not read back as written' };
  }
  onStage?.('check', item.noteId);

  const approved = isApproved(root, approvableOf({ kind: 'note', note }).entryId, item.sha256);
  if (approved) {
    const pageApproval = approvableOf({ kind: 'page', filename: stored.id, fileSha256: stored.sha256 });
    approveEntry(root, pageApproval.entryId, pageApproval.sha256);
  }
  onStage?.('approve', item.noteId);

  if (!(await markNote(root, item.noteId, { page: stored.id, sha256: item.sha256 }))) return { kind: 'changed', noteId: item.noteId };
  onStage?.('mark', item.noteId);
  return { kind: 'moved', noteId: item.noteId, page: stored.id, created, approved };
}

/** Applies a previewed run: writes, checks and marks each note of its snapshot that still reads as it did at the preview. */
export async function applyConsolidation(root: string, runId: string, onStage?: ConsolidateStageHook): Promise<ConsolidateReport> {
  const snapshot = readSnapshot(root, runId);
  const outcomes: ConsolidateOutcome[] = [];
  for (const item of snapshot.items) outcomes.push(await moveNote(root, runId, item, onStage));
  return { runId, outcomes };
}

/**
 * Reverts a run: the notes of its snapshot are unmarked, so they are indexed again, and their pages are withdrawn. A note is left with its
 * pages, and named in the report with the reason, when the user changed it after the move: a page that is no longer active or that
 * does not hold the text of the note, or a note that is no longer in project memory. A withdrawn page keeps its text in the history and
 * is not removed. A repeat of the undo finishes what an interrupted one left.
 */
export async function undoConsolidation(root: string, runId: string, onStage?: ConsolidateStageHook): Promise<ConsolidateUndoReport> {
  const snapshot = readSnapshot(root, runId);
  const memory = await loadProjectMemory(root);
  const entries = listEntries(root);
  const restored: Array<{ noteId: string; marked: boolean; pages: EntryRecord[] }> = [];
  const kept: ConsolidateUndoReport['kept'] = [];
  for (const id of new Set(snapshot.items.map(item => item.noteId))) {
    const note = memory?.customNotes.find(candidate => noteId(candidate) === id);
    const pages = entries.filter(entry => entry.movedFromNote === id);
    if (note === undefined) {
      if (pages.length > 0) kept.push({ noteId: id, reason: 'the note is no longer in project memory' });
      continue;
    }
    const reason = undoBlockOf(note, pages);
    if (reason === null) restored.push({ noteId: id, marked: note.moved !== undefined, pages });
    else kept.push({ noteId: id, reason });
  }

  const unmarked = await unmarkNotes(root, new Set(restored.filter(item => item.marked).map(item => item.noteId)));
  onStage?.('unmark');

  const withdrawn: string[] = [];
  for (const { noteId: id, pages } of restored) {
    for (const entry of pages) {
      if (entry.lifecycle !== 'active') continue;
      runWikiLifecycle(root, {
        action: 'withdraw',
        page: entry.id,
        expectedRevision: entry.revision,
        requestId: requestIdOf('consolidate-undo', runId, id, entry),
        reason: UNDO_REASON,
      });
      withdrawn.push(entry.id);
      onStage?.('withdraw', id);
    }
  }
  return { runId, unmarked, withdrawn, kept };
}
