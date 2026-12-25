/**
 * Import of a memory bundle into a project. The bundle is linted first and a critical issue refuses it. Each element is written
 * through the existing paths (project memory, wiki pages, skill and notepad files, the events database) unless the live element
 * already has the same content. `--prune` removes what an earlier import of the same bundle wrote and the bundle no longer has,
 * and only for a bundle that is complete and whose corpus digest matches its concept files.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { SCHEMA_VERSION } from '../../hooks/project-memory/constants.js';
import { getMemoryPath, loadProjectMemory, saveProjectMemory, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import type { CustomNote, ProjectMemory, UserDirective } from '../../hooks/project-memory/types.js';
import { deletePage, readPage, updateIndexUnsafe, withWikiLock, writePageUnsafe } from '../../hooks/wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import { getOmcRoot, getWorktreeNotepadPath } from '../../lib/worktree-paths.js';
import { localOmcPath } from '../../../scripts/lib/state-root.mjs';
import {
  closeEvents,
  insertObservation,
  insertSummary,
  observationRows,
  openEvents,
  summaryRows,
} from '../../../scripts/lib/observation-store.mjs';
import { type BundleElement, corpusDigest, elementsOf, rootIndexData } from './bundle.js';
import { directiveElementId, noteId } from './collect.js';
import { lintBundle, type LintResult } from './lint.js';

const EVENT_ROW_LIMIT = 100_000;

export interface ImportOptions {
  projectRoot: string;
  /** The bundle files, from a directory or from the JSON form. */
  files: Map<string, string>;
  dryRun?: boolean;
  prune?: boolean;
}

export interface ImportReport {
  /** 0 done, 1 a prune was refused, 2 the bundle was refused. */
  code: 0 | 1 | 2;
  /** Why the bundle was refused (a critical lint issue or an unreadable bundle). */
  refused?: string;
  /** Why the prune was refused. */
  pruneRefused?: string;
  written: number;
  unchanged: number;
  /** The elements a real import would write (dry run only). */
  wouldWrite: number;
  /** Elements removed by --prune, or null when no prune ran. */
  removed: number | null;
  lint: LintResult;
}

/** Elements of kinds that --prune can remove: the ones an import writes into the project memory, the wiki and the skills. */
const PRUNABLE = new Set(['note', 'directive', 'wiki', 'skill']);

function journalPath(omcRoot: string): string {
  return join(omcRoot, 'state', 'memory-import', 'bundles.json');
}

function readJournal(omcRoot: string): Record<string, Array<{ kind: string; id: string }>> {
  const path = journalPath(omcRoot);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, Array<{ kind: string; id: string }>>;
  } catch {
    return {};
  }
}

function writeJournal(omcRoot: string, journal: Record<string, Array<{ kind: string; id: string }>>): void {
  mkdirSync(dirname(journalPath(omcRoot)), { recursive: true });
  atomicWriteFileSync(journalPath(omcRoot), `${JSON.stringify(journal, null, 2)}\n`);
}

/** An empty project memory, as a new project gets it. */
export function emptyProjectMemory(projectRoot: string): ProjectMemory {
  return {
    version: SCHEMA_VERSION,
    lastScanned: Date.now(),
    projectRoot,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  } as ProjectMemory;
}

type Outcome = 'written' | 'unchanged';

/** Applies the note and directive elements to the project memory. Returns the outcome of each and whether the memory changed. */
function applyMemoryElements(memory: ProjectMemory, elements: BundleElement[]): { outcome: Map<string, Outcome>; changed: boolean } {
  const outcome = new Map<string, Outcome>();
  let changed = false;
  for (const element of elements) {
    const key = `${element.kind}:${element.id}`;
    if (element.kind === 'note') {
      const entry: CustomNote = {
        timestamp: Number(element.meta.timestamp),
        source: (element.meta.source === 'learned' ? 'learned' : 'manual'),
        category: String(element.meta.category ?? ''),
        content: element.body,
      };
      const index = memory.customNotes.findIndex((note) => noteId(note) === element.id);
      if (index === -1) {
        memory.customNotes.push(entry);
        outcome.set(key, 'written');
        changed = true;
      } else if (JSON.stringify(memory.customNotes[index]) === JSON.stringify(entry)) {
        outcome.set(key, 'unchanged');
      } else {
        memory.customNotes[index] = entry;
        outcome.set(key, 'written');
        changed = true;
      }
    } else if (element.kind === 'directive') {
      const directive = element.meta as unknown as UserDirective;
      const index = memory.userDirectives.findIndex((entry) => directiveElementId(entry) === element.id);
      if (index === -1) {
        memory.userDirectives.push(directive);
        outcome.set(key, 'written');
        changed = true;
      } else if (JSON.stringify(memory.userDirectives[index]) === JSON.stringify(directive)) {
        outcome.set(key, 'unchanged');
      } else {
        memory.userDirectives[index] = directive;
        outcome.set(key, 'written');
        changed = true;
      }
    }
  }
  return { outcome, changed };
}

/** The project memory of a project, read under its lock. Dry runs only read; a real import creates the memory when missing. */
async function importMemoryElements(projectRoot: string, elements: BundleElement[], dryRun: boolean): Promise<Map<string, Outcome>> {
  if (elements.length === 0) return new Map();
  if (dryRun) {
    return applyMemoryElements((await loadProjectMemory(projectRoot)) ?? emptyProjectMemory(projectRoot), elements).outcome;
  }
  mkdirSync(dirname(getMemoryPath(projectRoot)), { recursive: true });
  return withProjectMemoryLock(projectRoot, async () => {
    const memory = (await loadProjectMemory(projectRoot)) ?? emptyProjectMemory(projectRoot);
    const result = applyMemoryElements(memory, elements);
    if (result.changed) await saveProjectMemory(projectRoot, memory);
    return result.outcome;
  });
}

/** The wiki pages of the bundle: written when the live page has other content. */
function importWikiElements(projectRoot: string, elements: BundleElement[], dryRun: boolean): Map<string, Outcome> {
  const outcome = new Map<string, Outcome>();
  const toWrite: WikiPage[] = [];
  for (const element of elements) {
    const key = `wiki:${element.id}`;
    const frontmatter = element.meta.frontmatter as WikiPageFrontmatter | undefined;
    if (!frontmatter) throw new Error(`wiki page ${element.id} has no frontmatter`);
    const filename = `${element.id}.md`;
    const live = readPage(projectRoot, filename);
    if (live && live.content === element.body) {
      outcome.set(key, 'unchanged');
    } else {
      outcome.set(key, 'written');
      toWrite.push({ filename, frontmatter, content: element.body });
    }
  }
  if (!dryRun && toWrite.length > 0) {
    withWikiLock(projectRoot, () => {
      for (const page of toWrite) writePageUnsafe(projectRoot, page);
      updateIndexUnsafe(projectRoot);
    });
  }
  return outcome;
}

/** The skill files and the notepad: written when the live file has other content. */
function importFileElements(projectRoot: string, elements: BundleElement[], dryRun: boolean): Map<string, Outcome> {
  const outcome = new Map<string, Outcome>();
  for (const element of elements) {
    const key = `${element.kind}:${element.id}`;
    const target = element.kind === 'notepad'
      ? getWorktreeNotepadPath(projectRoot)
      : localOmcPath(projectRoot, 'skills', `${element.id}.md`);
    if (existsSync(target) && readFileSync(target, 'utf8') === element.body) {
      outcome.set(key, 'unchanged');
      continue;
    }
    outcome.set(key, 'written');
    if (!dryRun) {
      mkdirSync(dirname(target), { recursive: true });
      atomicWriteFileSync(target, element.body);
    }
  }
  return outcome;
}

/** The observations and summaries: a row is added unless the store already has one with the same fields. */
function importEventElements(omcRoot: string, elements: BundleElement[], dryRun: boolean): Map<string, Outcome> {
  const outcome = new Map<string, Outcome>();
  if (elements.length === 0) return outcome;
  const db = openEvents(omcRoot, { create: !dryRun });
  if (!db) throw new Error('the observation store is unavailable: run npm rebuild better-sqlite3');
  try {
    const keyOf = (kind: string, fields: unknown[]) => `${kind}\n${JSON.stringify(fields)}`;
    const live = new Set<string>([
      ...observationRows(db, EVENT_ROW_LIMIT).map((row) => keyOf('observation', [row.session, row.ts, row.type, row.title, row.narrative])),
      ...summaryRows(db, EVENT_ROW_LIMIT).map((row) => keyOf('summary', [row.session, row.ts, row.investigated, row.learned, row.completed, row.notes])),
    ]);
    for (const element of elements) {
      const key = `${element.kind}:${element.id}`;
      const meta = element.meta;
      const fields = element.kind === 'observation'
        ? [meta.session, meta.ts, meta.type, meta.title, element.body]
        : [meta.session, meta.ts, meta.investigated, meta.learned, meta.completed, meta.notes];
      if (live.has(keyOf(element.kind, fields))) {
        outcome.set(key, 'unchanged');
        continue;
      }
      outcome.set(key, 'written');
      if (dryRun) continue;
      if (element.kind === 'observation') {
        insertObservation(db, String(meta.session), Number(meta.ts), {
          type: String(meta.type ?? ''),
          title: String(meta.title ?? ''),
          narrative: element.body,
          files: String(meta.files ?? ''),
          concepts: String(meta.concepts ?? ''),
        });
      } else {
        insertSummary(db, String(meta.session), Number(meta.ts), {
          investigated: String(meta.investigated ?? ''),
          learned: String(meta.learned ?? ''),
          completed: String(meta.completed ?? ''),
          notes: String(meta.notes ?? ''),
        });
      }
      live.add(keyOf(element.kind, fields));
    }
  } finally {
    closeEvents(db);
  }
  return outcome;
}

/** Removes the elements an earlier import of this bundle wrote and the bundle no longer has. Returns how many were removed. */
async function removeStaleElements(projectRoot: string, stale: Array<{ kind: string; id: string }>): Promise<number> {
  let removed = 0;
  const memoryStale = stale.filter((entry) => entry.kind === 'note' || entry.kind === 'directive');
  if (memoryStale.length > 0 && existsSync(getMemoryPath(projectRoot))) {
    removed += await withProjectMemoryLock(projectRoot, async () => {
      const memory = await loadProjectMemory(projectRoot);
      if (!memory) return 0;
      let count = 0;
      for (const entry of memoryStale) {
        if (entry.kind === 'note') {
          const before = memory.customNotes.length;
          memory.customNotes = memory.customNotes.filter((note) => noteId(note) !== entry.id);
          count += before - memory.customNotes.length;
        } else {
          const before = memory.userDirectives.length;
          memory.userDirectives = memory.userDirectives.filter((directive) => directiveElementId(directive) !== entry.id);
          count += before - memory.userDirectives.length;
        }
      }
      if (count > 0) await saveProjectMemory(projectRoot, memory);
      return count;
    });
  }
  for (const entry of stale) {
    if (entry.kind === 'wiki' && deletePage(projectRoot, `${entry.id}.md`)) removed++;
    if (entry.kind === 'skill') {
      const target = localOmcPath(projectRoot, 'skills', `${entry.id}.md`);
      if (existsSync(target)) {
        unlinkSync(target);
        removed++;
      }
    }
  }
  return removed;
}

/**
 * Imports a bundle into the project. Returns the report; the CLI prints it. Throws only when the observation store is needed and
 * unavailable.
 */
export async function importMemoryBundle(options: ImportOptions): Promise<ImportReport> {
  const { projectRoot, files } = options;
  const dryRun = options.dryRun === true;
  const lint = lintBundle(files);
  const empty = { written: 0, unchanged: 0, wouldWrite: 0, removed: null, lint };
  if (lint.code === 2) {
    const critical = lint.issues.filter((issue) => issue.severity === 'critical').map((issue) => `${issue.code} ${issue.path}`);
    return { ...empty, code: 2, refused: `bundle refused by lint: ${critical.join('; ')}` };
  }

  let elements: BundleElement[];
  try {
    elements = elementsOf(files);
  } catch (error) {
    return { ...empty, code: 2, refused: `bundle unreadable: ${(error as Error).message}` };
  }
  const bundleId = typeof rootIndexData(files)?.bundle_id === 'string' ? String(rootIndexData(files)?.bundle_id) : '';
  const omcRoot = getOmcRoot(projectRoot);

  const outcome = new Map<string, Outcome>();
  const byKind = (kinds: string[]) => elements.filter((element) => kinds.includes(element.kind));
  for (const [key, value] of await importMemoryElements(projectRoot, byKind(['note', 'directive']), dryRun)) outcome.set(key, value);
  for (const [key, value] of importWikiElements(projectRoot, byKind(['wiki']), dryRun)) outcome.set(key, value);
  for (const [key, value] of importFileElements(projectRoot, byKind(['skill', 'notepad']), dryRun)) outcome.set(key, value);
  for (const [key, value] of importEventElements(omcRoot, byKind(['observation', 'summary']), dryRun)) outcome.set(key, value);

  const written = [...outcome.values()].filter((value) => value === 'written').length;
  const unchanged = outcome.size - written;
  if (dryRun) return { ...empty, code: 0, written: 0, unchanged, wouldWrite: written, lint };

  const current = elements.filter((element) => PRUNABLE.has(element.kind)).map((element) => ({ kind: element.kind, id: element.id }));
  const journal = readJournal(omcRoot);
  const previous = journal[bundleId] ?? [];
  let removed: number | null = null;
  let pruneRefused: string | undefined;
  if (options.prune === true) {
    const root = rootIndexData(files);
    if (root?.complete !== true) pruneRefused = 'bundle is not complete';
    else if (root.corpus_digest !== corpusDigest(files)) pruneRefused = 'corpus digest does not match the concept files';
    else if (elements.length === 0) pruneRefused = 'bundle has no concepts';
    if (pruneRefused === undefined) {
      const keep = new Set(current.map((entry) => `${entry.kind}:${entry.id}`));
      const stale = previous.filter((entry) => PRUNABLE.has(entry.kind) && !keep.has(`${entry.kind}:${entry.id}`));
      removed = await removeStaleElements(projectRoot, stale);
    }
  }
  if (bundleId !== '') {
    journal[bundleId] = current;
    writeJournal(omcRoot, journal);
  }
  return {
    code: pruneRefused === undefined ? 0 : 1,
    pruneRefused,
    written,
    unchanged,
    wouldWrite: 0,
    removed,
    lint,
  };
}
