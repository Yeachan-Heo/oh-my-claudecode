import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { noteId } from '../../../hooks/project-memory/note-id.js';
import { loadProjectMemory, saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import type { CustomNote, ProjectMemory } from '../../../hooks/project-memory/types.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { collectMemoryDocs } from '../../../hooks/wiki/memory-index.js';
import { approvableOf } from '../approvable.js';
import { approveEntry, isApproved } from '../approvals.js';
import {
  applyConsolidation,
  previewConsolidation,
  takeConsolidationSnapshot,
  undoConsolidation,
  type ConsolidateStage,
  type ConsolidateStageHook,
} from '../consolidate.js';
import { createEntry, listEntries, readEntry, type EntryRecord } from '../entries.js';

const NOTE_TEXT = 'Deploy runs on Thursday.';

let base: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let savedStateDir: string | undefined;
let savedMemory: string | undefined;
let savedHistory: string | undefined;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'consolidate-')));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  savedStateDir = process.env.OMC_STATE_DIR;
  savedMemory = process.env.OMC_MEMORY;
  savedHistory = process.env.OMC_WIKI_HISTORY;
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  mkdirSync(process.env.HOME, { recursive: true });
  delete process.env.OMC_STATE_DIR;
  // The move needs the wiki history, which OMC_MEMORY=1 turns on.
  process.env.OMC_MEMORY = '1';
  delete process.env.OMC_WIKI_HISTORY;
  clearWorktreeCache();
});

afterEach(() => {
  restoreEnv('HOME', savedHome);
  restoreEnv('USERPROFILE', savedUserProfile);
  restoreEnv('OMC_STATE_DIR', savedStateDir);
  restoreEnv('OMC_MEMORY', savedMemory);
  restoreEnv('OMC_WIKI_HISTORY', savedHistory);
  rmSync(base, { recursive: true, force: true });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function projectOf(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function manual(content: string, timestamp: number, extra: Partial<CustomNote> = {}): CustomNote {
  return { timestamp, source: 'manual', category: 'deploy', content, ...extra };
}

function memoryOf(dir: string, customNotes: CustomNote[]): ProjectMemory {
  return {
    version: '1.0.0',
    lastScanned: 1,
    projectRoot: dir,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes,
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  };
}

async function saveNotes(dir: string, customNotes: CustomNote[]): Promise<void> {
  await saveProjectMemory(dir, memoryOf(dir, customNotes), { throwOnError: true });
}

async function notesOf(dir: string): Promise<CustomNote[]> {
  return (await loadProjectMemory(dir))?.customNotes ?? [];
}

function pagesMovedFrom(dir: string, id: string): EntryRecord[] {
  return listEntries(dir).filter(entry => entry.movedFromNote === id);
}

/** Stops a run at one stage: the hook throws the first time that stage is reached. */
function stopAt(stage: ConsolidateStage): ConsolidateStageHook {
  let stopped = false;
  return current => {
    if (current !== stage || stopped) return;
    stopped = true;
    throw new Error(`stopped at ${stage}`);
  };
}

/** Previews the project and stores the preview as a run, as the command does. */
async function snapshotRun(dir: string): Promise<string> {
  return takeConsolidationSnapshot(dir, await previewConsolidation(dir));
}

describe('omc memory consolidate', () => {
  it('previews only manual, unconflicted notes that have not moved, and writes nothing', async () => {
    const dir = projectOf('preview');
    const moved = noteId(manual('Already moved.', 4));
    await saveNotes(dir, [
      manual(NOTE_TEXT, 1),
      { timestamp: 2, source: 'learned', category: 'runtime', content: 'Node 20' },
      manual('Conflicted.', 3, { conflicted: true }),
      manual('   ', 5),
      manual('Already moved.', 4, { moved: { page: 'old.md', sha256: approvableOf({ kind: 'note', note: manual('Already moved.', 4) }).sha256 } }),
    ]);

    const candidates = await previewConsolidation(dir);

    expect(candidates.map(candidate => candidate.noteId)).toEqual([noteId(manual(NOTE_TEXT, 1))]);
    expect(candidates[0]).toMatchObject({ title: NOTE_TEXT, approved: false });
    expect(candidates.map(candidate => candidate.noteId)).not.toContain(moved);
    expect(listEntries(dir)).toEqual([]);
    expect((await notesOf(dir)).map(note => note.moved === undefined)).toEqual([true, true, true, true, false]);
  });

  it('writes the page with the note text and its source, reads it back, and marks the note', async () => {
    const dir = projectOf('apply');
    await saveNotes(dir, [manual(NOTE_TEXT, 1)]);
    const id = noteId(manual(NOTE_TEXT, 1));
    const runId = await snapshotRun(dir);

    const report = await applyConsolidation(dir, runId);

    expect(report.outcomes).toEqual([expect.objectContaining({ kind: 'moved', noteId: id, created: true, approved: false })]);
    const [page] = pagesMovedFrom(dir, id);
    expect(page).toMatchObject({ title: NOTE_TEXT, lifecycle: 'active', movedFromNote: id });
    expect(page.content).toBe(`\n# ${NOTE_TEXT}\n\n${NOTE_TEXT}\n`);
    expect(page.sources).toContain(`moved-note:${id}`);
    const [note] = await notesOf(dir);
    expect(note.moved).toEqual({ page: page.id, sha256: approvableOf({ kind: 'note', note: manual(NOTE_TEXT, 1) }).sha256 });
  });

  it('a moved note is left out of the index and its page is in it; an edit brings the note back', async () => {
    const dir = projectOf('index');
    await saveNotes(dir, [manual(NOTE_TEXT, 1)]);
    await applyConsolidation(dir, await snapshotRun(dir));

    const indexed = await collectMemoryDocs(dir);
    expect(indexed.some(doc => doc.kind === 'note' && doc.content === NOTE_TEXT)).toBe(false);
    expect(indexed.some(doc => doc.kind === 'wiki' && doc.content.includes(NOTE_TEXT))).toBe(true);

    await saveNotes(dir, [manual('Deploy runs on Friday.', 1, { moved: (await notesOf(dir))[0].moved })]);
    const edited = await collectMemoryDocs(dir);
    expect(edited.some(doc => doc.kind === 'note' && doc.content === 'Deploy runs on Friday.')).toBe(true);
  });

  it('gives the page the approval of the note only when the note is approved for this text', async () => {
    const dir = projectOf('approval');
    const approved = manual(NOTE_TEXT, 1);
    const unapproved = manual('Review the billing ports.', 2);
    await saveNotes(dir, [approved, unapproved]);
    const shown = approvableOf({ kind: 'note', note: approved });
    approveEntry(dir, shown.entryId, shown.sha256);

    const candidates = await previewConsolidation(dir);
    expect(candidates.find(candidate => candidate.noteId === shown.entryId)?.approved).toBe(true);
    const report = await applyConsolidation(dir, await takeConsolidationSnapshot(dir, candidates));

    const firstPage = pagesMovedFrom(dir, shown.entryId)[0];
    const secondPage = pagesMovedFrom(dir, noteId(unapproved))[0];
    expect(isApproved(dir, firstPage.id, firstPage.sha256)).toBe(true);
    expect(isApproved(dir, secondPage.id, secondPage.sha256)).toBe(false);
    expect(report.outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'moved', noteId: shown.entryId, approved: true }),
      expect.objectContaining({ kind: 'moved', noteId: noteId(unapproved), approved: false }),
    ]));
  });

  it('lists a note changed after the preview and does not move it', async () => {
    const dir = projectOf('changed');
    const original = manual(NOTE_TEXT, 1);
    await saveNotes(dir, [original]);
    const runId = await snapshotRun(dir);
    await saveNotes(dir, [manual('Deploy runs on Friday.', 1)]);

    const report = await applyConsolidation(dir, runId);

    expect(report.outcomes).toEqual([{ kind: 'changed', noteId: noteId(original) }]);
    expect(listEntries(dir)).toEqual([]);
    const [note] = await notesOf(dir);
    expect(note).toMatchObject({ content: 'Deploy runs on Friday.' });
    expect(note.moved).toBeUndefined();
  });

  it('a second run over the same notes writes no entries', async () => {
    const dir = projectOf('second');
    await saveNotes(dir, [manual(NOTE_TEXT, 1)]);
    const runId = await snapshotRun(dir);
    await applyConsolidation(dir, runId);
    const before = listEntries(dir).map(entry => entry.id);

    expect(await previewConsolidation(dir)).toEqual([]);
    const again = await applyConsolidation(dir, runId);

    expect(again.outcomes.map(outcome => outcome.kind)).toEqual(['already']);
    expect(listEntries(dir).map(entry => entry.id)).toEqual(before);
  });

  it('a page with the same title and other text is a conflict: it is not overwritten and the note stays unmarked', async () => {
    const dir = projectOf('title-conflict');
    createEntry(dir, { title: NOTE_TEXT, body: 'Other text.' });
    await saveNotes(dir, [manual(NOTE_TEXT, 1)]);

    const report = await applyConsolidation(dir, await snapshotRun(dir));

    expect(report.outcomes).toEqual([expect.objectContaining({ kind: 'conflict', noteId: noteId(manual(NOTE_TEXT, 1)) })]);
    expect(listEntries(dir)[0].content).toContain('Other text.');
    expect(listEntries(dir)).toHaveLength(1);
    expect((await notesOf(dir))[0].moved).toBeUndefined();
  });

  it('a page that names the note with other text is a conflict: no second page is written', async () => {
    const dir = projectOf('text-conflict');
    const note = manual(NOTE_TEXT, 1);
    await saveNotes(dir, [note]);
    createEntry(dir, { title: 'Edited by hand', body: 'Edited by hand.', movedFromNote: noteId(note) });

    const report = await applyConsolidation(dir, await snapshotRun(dir));

    expect(report.outcomes).toEqual([expect.objectContaining({ kind: 'conflict', noteId: noteId(note) })]);
    expect(pagesMovedFrom(dir, noteId(note))).toHaveLength(1);
    expect((await notesOf(dir))[0].moved).toBeUndefined();
  });

  describe('an interrupted run is finished by the next one', () => {
    it.each(['snapshot', 'write', 'check', 'approve', 'mark'] as const)('stopped at %s', async stage => {
      const dir = projectOf(`stop-${stage}`);
      const note = manual(NOTE_TEXT, 1);
      const shown = approvableOf({ kind: 'note', note });
      await saveNotes(dir, [note]);
      approveEntry(dir, shown.entryId, shown.sha256);

      let runId: string;
      if (stage === 'snapshot') {
        await expect(takeConsolidationSnapshot(dir, await previewConsolidation(dir), stopAt(stage))).rejects.toThrow('stopped at snapshot');
        runId = await snapshotRun(dir);
      } else {
        runId = await snapshotRun(dir);
        await expect(applyConsolidation(dir, runId, stopAt(stage))).rejects.toThrow(`stopped at ${stage}`);
      }

      // The note is still there, and a mark only ever names a page that exists.
      const [held] = await notesOf(dir);
      expect(held.content).toBe(NOTE_TEXT);
      if (held.moved !== undefined) expect(readEntry(dir, held.moved.page)).not.toBeNull();
      expect(pagesMovedFrom(dir, shown.entryId).length).toBeLessThanOrEqual(1);

      // The repeat applies the same run: a page written or marked under it is finished, not written a second time.
      const report = await applyConsolidation(dir, runId);

      expect(report.outcomes).toEqual([expect.objectContaining({ noteId: shown.entryId })]);
      expect(report.outcomes[0].kind).toMatch(/^(moved|already)$/);
      const pages = pagesMovedFrom(dir, shown.entryId);
      expect(pages).toHaveLength(1);
      expect(pages[0].lifecycle).toBe('active');
      expect(isApproved(dir, pages[0].id, pages[0].sha256)).toBe(true);
      expect((await notesOf(dir))[0].moved).toEqual({ page: pages[0].id, sha256: shown.sha256 });
    });
  });

  describe('undo', () => {
    it('withdraws the page, unmarks the note and keeps the page text', async () => {
      const dir = projectOf('undo');
      await saveNotes(dir, [manual(NOTE_TEXT, 1)]);
      const runId = await snapshotRun(dir);
      await applyConsolidation(dir, runId);
      const [page] = listEntries(dir);

      const report = await undoConsolidation(dir, runId);

      expect(report).toEqual({ runId, unmarked: 1, withdrawn: [page.id], kept: [] });
      expect(readEntry(dir, page.id)).toMatchObject({ lifecycle: 'withdrawn', content: page.content });
      expect((await notesOf(dir))[0].moved).toBeUndefined();
      expect((await collectMemoryDocs(dir)).some(doc => doc.kind === 'note' && doc.content === NOTE_TEXT)).toBe(true);
    });

    it('unmarks the note when its page was deleted from disk, and withdraws nothing', async () => {
      const dir = projectOf('undo-deleted');
      await saveNotes(dir, [manual(NOTE_TEXT, 1)]);
      const runId = await snapshotRun(dir);
      await applyConsolidation(dir, runId);
      const [page] = listEntries(dir);
      rmSync(page.path);

      const report = await undoConsolidation(dir, runId);

      expect(report).toEqual({ runId, unmarked: 1, withdrawn: [], kept: [] });
      expect((await notesOf(dir))[0].moved).toBeUndefined();
      expect((await collectMemoryDocs(dir)).some(doc => doc.kind === 'note' && doc.content === NOTE_TEXT)).toBe(true);
    });

    it('leaves a page the user edited after the move, with its note, and reports why', async () => {
      const dir = projectOf('undo-edited');
      const note = manual(NOTE_TEXT, 1);
      await saveNotes(dir, [note]);
      const runId = await snapshotRun(dir);
      await applyConsolidation(dir, runId);
      const [page] = listEntries(dir);
      runWikiLifecycle(dir, {
        action: 'edit',
        page: page.id,
        content: 'Deploy runs on Friday.',
        expectedRevision: page.revision,
        requestId: 'test-edit-after-move',
        reason: 'edited by hand in a test',
      });

      const report = await undoConsolidation(dir, runId);

      expect(report).toEqual({
        runId,
        unmarked: 0,
        withdrawn: [],
        kept: [{ noteId: noteId(note), reason: expect.stringContaining(page.id) }],
      });
      expect(readEntry(dir, page.id)).toMatchObject({ lifecycle: 'active', content: `\n# ${NOTE_TEXT}\n\nDeploy runs on Friday.\n` });
      expect((await notesOf(dir))[0].moved).toEqual({ page: page.id, sha256: approvableOf({ kind: 'note', note }).sha256 });
      expect((await collectMemoryDocs(dir)).some(doc => doc.kind === 'note' && doc.content === NOTE_TEXT)).toBe(false);
    });

    it.each(['unmark', 'withdraw'] as const)('stopped at %s, a repeat of the undo finishes it', async stage => {
      const dir = projectOf(`undo-${stage}`);
      await saveNotes(dir, [manual(NOTE_TEXT, 1)]);
      const runId = await snapshotRun(dir);
      await applyConsolidation(dir, runId);
      const [page] = listEntries(dir);

      await expect(undoConsolidation(dir, runId, stopAt(stage))).rejects.toThrow(`stopped at ${stage}`);
      // Whatever the stop left, the note is not lost and its page is still on disk.
      expect(readEntry(dir, page.id)).not.toBeNull();
      expect((await notesOf(dir))[0].content).toBe(NOTE_TEXT);

      await undoConsolidation(dir, runId);

      expect(readEntry(dir, page.id)?.lifecycle).toBe('withdrawn');
      expect((await notesOf(dir))[0].moved).toBeUndefined();
    });

    it('apply, undo, apply and undo again on one run: the second undo withdraws the page', async () => {
      const dir = projectOf('undo-twice');
      await saveNotes(dir, [manual(NOTE_TEXT, 1)]);
      const runId = await snapshotRun(dir);
      await applyConsolidation(dir, runId);
      await undoConsolidation(dir, runId);
      await applyConsolidation(dir, runId);
      const [page] = listEntries(dir);

      const report = await undoConsolidation(dir, runId);

      expect(report).toEqual({ runId, unmarked: 1, withdrawn: [page.id], kept: [] });
      expect(readEntry(dir, page.id)?.lifecycle).toBe('withdrawn');
      expect((await notesOf(dir))[0].moved).toBeUndefined();
      expect((await collectMemoryDocs(dir)).some(doc => doc.kind === 'note' && doc.content === NOTE_TEXT)).toBe(true);
    });

    it('after an undo the next run restates the withdrawn page instead of writing a second one', async () => {
      const dir = projectOf('restate');
      await saveNotes(dir, [manual(NOTE_TEXT, 1)]);
      const first = await snapshotRun(dir);
      await applyConsolidation(dir, first);
      await undoConsolidation(dir, first);

      const report = await applyConsolidation(dir, await snapshotRun(dir));

      expect(report.outcomes).toEqual([expect.objectContaining({ kind: 'moved', created: false })]);
      const pages = listEntries(dir);
      expect(pages).toHaveLength(1);
      expect(pages[0].lifecycle).toBe('active');
    });
  });

  it('refuses a run that has no snapshot, and a run id that is not one', async () => {
    const dir = projectOf('refused');
    await saveNotes(dir, [manual(NOTE_TEXT, 1)]);

    await expect(applyConsolidation(dir, '00000000-0000-4000-8000-000000000000')).rejects.toThrow('no snapshot for run');
    await expect(applyConsolidation(dir, '../escape')).rejects.toThrow('not a run id');
  });
});
