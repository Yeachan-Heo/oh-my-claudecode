/**
 * Import of a memory bundle into a project. The bundle is linted first and a critical issue refuses it. Each element is written
 * through the existing paths (project memory, wiki pages, skill and notepad files, the events database) only when the live element
 * differs from the bundle once both are masked the same way, and every part of it that the bundle carries only masked is kept, so a
 * secret or a private block in the project is not replaced by its masked form. `--prune` removes what an earlier import of the same bundle created and the bundle no longer has; an element changed
 * locally since that import is spared.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { SCHEMA_VERSION } from '../../hooks/project-memory/constants.js';
import { getMemoryPath, loadProjectMemory, saveProjectMemory, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import type { CustomNote, ProjectMemory, UserDirective } from '../../hooks/project-memory/types.js';
import { STATE_KEYS } from '../../hooks/wiki/lifecycle.js';
import { deletePage, readPage, serializePage, updateIndexUnsafe, withWikiLock, writePageUnsafe } from '../../hooks/wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import { assertNoBlacklistedField, assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { getOmcRoot, getWorktreeNotepadPath } from '../../lib/worktree-paths.js';
import {
  closeEvents,
  insertObservation,
  insertSummary,
  observationRows,
  observationStoreUnavailableReason,
  openEvents,
  summaryRows,
} from '../../../scripts/lib/observation-store.mjs';
import { type BundleElement, canonicalJson, corpusDigest, elementsOf, rootIndexData, sha256 } from './bundle.js';
import {
  collectElements,
  directiveBundleId,
  maskBundleText,
  maskValue,
  noteElementId,
  skillPathOf,
  skillSegmentsOf,
} from './collect.js';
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
  /** 0 done, 1 done with warnings or a prune was refused, 2 the bundle was refused. */
  code: 0 | 1 | 2;
  /** Why the bundle was refused (a critical lint issue or an unreadable bundle). */
  refused?: string;
  /** Why the prune was refused. */
  pruneRefused?: string;
  /** Elements created or updated (a dry run: the ones it would write is in `wouldWrite`). */
  written: number;
  unchanged: number;
  /** The elements a real import would write (dry run only). */
  wouldWrite: number;
  /** Elements removed by --prune, or null when no prune ran. */
  removed: number | null;
  /** Parts of the bundle that were not imported, and why. */
  warnings: string[];
  lint: LintResult;
}

/** Elements of kinds that --prune can remove: the ones an import writes into the project memory, the wiki and the skills. */
const PRUNABLE = new Set(['note', 'directive', 'wiki', 'skill']);

/**
 * Throws `BLACKLISTED:<id>` when a text the bundle would write matches an entry (OMC_MEMORY_GUARD=1). Called before the first write, so one
 * text refuses the whole bundle. Notes and directives are checked as the project memory holds them, wiki pages as their frontmatter and body.
 */
function assertBundleNotBlacklisted(projectRoot: string, elements: BundleElement[]): void {
  for (const element of elements) {
    if (element.kind === 'note') assertNoBlacklistedField(projectRoot, { category: element.meta.category, content: element.body });
    else if (element.kind === 'directive') assertNoBlacklistedField(projectRoot, { ...element.meta, directive: element.body });
    else if (element.kind === 'wiki') assertNoBlacklistedField(projectRoot, { ...(element.meta.frontmatter as object), content: element.body });
    else assertNotBlacklisted(projectRoot, [element.body, ...Object.values(element.meta).filter((value): value is string => typeof value === 'string')]);
  }
}

/**
 * Why the blacklist refuses the bundle, or undefined when it does not. The sync asks before it writes any conflict copy.
 */
export function blacklistRefusalOf(projectRoot: string, files: Map<string, string>): string | undefined {
  try {
    assertBundleNotBlacklisted(projectRoot, elementsOf(files));
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * The recall approval belongs to this device: a bundle does not carry it over, and a page keeps the approval it has here (a new page has none).
 */
function withLocalRecall(frontmatter: WikiPageFrontmatter, live: WikiPageFrontmatter | null): WikiPageFrontmatter {
  const next: WikiPageFrontmatter = { ...frontmatter };
  delete next.recall;
  delete next.recall_summary;
  if (live?.recall !== undefined) next.recall = live.recall;
  if (live?.recall_summary !== undefined) next.recall_summary = live.recall_summary;
  return next;
}

/** What an import did to one element. */
type Outcome = 'created' | 'updated' | 'unchanged';

/** An element an import created or wrote, with the digest of the text it wrote. */
interface JournalEntry {
  kind: string;
  id: string;
  sha: string;
  /** The skill location of a skill entry: the file a prune removes. */
  location?: string;
}

/** The journal of the imports into this project, by bundle id. */
type Journal = Record<string, JournalEntry[]>;

const keyOf = (entry: { kind: string; id: string }): string => `${entry.kind}:${entry.id}`;

const UNREADABLE_MEMORY = 'the project memory file cannot be read; the notes and directives of the bundle were not imported';

function journalPath(omcRoot: string): string {
  return join(omcRoot, 'state', 'memory-import', 'bundles.json');
}

function readJournal(omcRoot: string): Journal {
  const path = journalPath(omcRoot);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Journal;
  } catch {
    return {};
  }
}

function writeJournal(omcRoot: string, journal: Journal): void {
  mkdirSync(dirname(journalPath(omcRoot)), { recursive: true });
  atomicWriteFileSync(journalPath(omcRoot), `${JSON.stringify(journal, null, 2)}\n`);
}

/** An empty project memory, as a new project gets it. Its scan time is old, so the project is scanned on first use. */
export function emptyProjectMemory(projectRoot: string): ProjectMemory {
  return {
    version: SCHEMA_VERSION,
    lastScanned: 1,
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

/** `incoming` with each line that is the masked form of a `live` line replaced by that line. */
function keepLocalLines(live: string, incoming: string): string {
  const local = new Map<string, string[]>();
  for (const line of live.split('\n')) {
    const masked = maskBundleText(line);
    // A line that masks to nothing, or holds half of a private block, cannot be told by its masked form.
    const tags = (tag: RegExp): number => line.match(tag)?.length ?? 0;
    if (masked === line || masked.trim() === '' || tags(/<private>/gi) !== tags(/<\/private>/gi)) continue;
    local.set(masked, [...(local.get(masked) ?? []), line]);
  }
  return incoming.split('\n').map((line) => local.get(line)?.shift() ?? line).join('\n');
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The value an import writes over a live one: each field, list item and text line of `incoming` that is the masked form of a live one
 * keeps the live one, so a secret or a private block in the project is not replaced by its masked form, also next to a change the
 * bundle does bring.
 */
function keepLocal<T>(live: unknown, incoming: T): T {
  const isMaskOf = (own: unknown, other: unknown): boolean => canonicalJson(maskValue(own)) === canonicalJson(other);
  if (isMaskOf(live, incoming)) return live as T;
  if (typeof live === 'string' && typeof incoming === 'string') return keepLocalLines(live, incoming) as T;
  if (Array.isArray(live) && Array.isArray(incoming)) return incoming.map((item) => live.find((own) => isMaskOf(own, item)) ?? item) as T;
  if (isRecord(live) && isRecord(incoming)) {
    return Object.fromEntries(Object.entries(incoming).map(([key, value]) => [key, keepLocal(live[key], value)])) as T;
  }
  return incoming;
}

/** Applies the note and directive elements to the project memory. Returns the outcome of each and whether the memory changed. */
function applyMemoryElements(memory: ProjectMemory, elements: BundleElement[]): { outcome: Map<string, Outcome>; changed: boolean } {
  const outcome = new Map<string, Outcome>();
  let changed = false;
  for (const element of elements) {
    const key = keyOf(element);
    if (element.kind === 'note') {
      const entry: CustomNote = {
        timestamp: Number(element.meta.timestamp),
        source: element.meta.source === 'learned' ? 'learned' : 'manual',
        category: String(element.meta.category ?? ''),
        content: element.body,
      };
      // A note matches by the id the bundle gave it, or by the id its text has now: a hand-edited concept keeps its old id.
      const current = noteElementId(entry);
      const index = memory.customNotes.findIndex((note) => {
        const id = noteElementId(note);
        return id === element.id || id === current;
      });
      if (index === -1) {
        memory.customNotes.push(entry);
        outcome.set(key, 'created');
        changed = true;
      } else {
        const next = keepLocal(memory.customNotes[index], entry);
        if (canonicalJson(next) === canonicalJson(memory.customNotes[index])) {
          outcome.set(key, 'unchanged');
        } else {
          memory.customNotes[index] = next;
          outcome.set(key, 'updated');
          changed = true;
        }
      }
    } else if (element.kind === 'directive') {
      // The directive text is the body of the concept; the meta holds the other fields.
      const directive: UserDirective = { ...(element.meta as unknown as UserDirective), directive: element.body };
      const current = directiveBundleId(directive);
      const index = memory.userDirectives.findIndex((entry) => {
        const id = directiveBundleId(entry);
        return id === element.id || id === current;
      });
      if (index === -1) {
        memory.userDirectives.push(directive);
        outcome.set(key, 'created');
        changed = true;
      } else {
        const next = keepLocal(memory.userDirectives[index], directive);
        if (canonicalJson(next) === canonicalJson(memory.userDirectives[index])) {
          outcome.set(key, 'unchanged');
        } else {
          memory.userDirectives[index] = next;
          outcome.set(key, 'updated');
          changed = true;
        }
      }
    }
  }
  return { outcome, changed };
}

/** The project memory of a project, read under its lock. A real import creates the memory when missing. */
async function importMemoryElements(
  projectRoot: string,
  elements: BundleElement[],
  dryRun: boolean,
): Promise<{ outcome: Map<string, Outcome>; warning?: string }> {
  if (elements.length === 0) return { outcome: new Map() };
  const path = getMemoryPath(projectRoot);
  // A memory file that exists but does not load is not replaced by an empty memory: the notes and directives are skipped instead.
  const unreadable = (stored: ProjectMemory | null): boolean => stored === null && existsSync(path);
  if (dryRun) {
    const stored = await loadProjectMemory(projectRoot);
    if (unreadable(stored)) return { outcome: new Map(), warning: UNREADABLE_MEMORY };
    return { outcome: applyMemoryElements(stored ?? emptyProjectMemory(projectRoot), elements).outcome };
  }
  mkdirSync(dirname(path), { recursive: true });
  return withProjectMemoryLock(projectRoot, async () => {
    const stored = await loadProjectMemory(projectRoot);
    if (unreadable(stored)) return { outcome: new Map<string, Outcome>(), warning: UNREADABLE_MEMORY };
    const memory = stored ?? emptyProjectMemory(projectRoot);
    const result = applyMemoryElements(memory, elements);
    if (result.changed) await saveProjectMemory(projectRoot, memory);
    return { outcome: result.outcome };
  });
}

/**
 * The frontmatter a bundle page takes over a live page. A supersede or a withdraw changes only the frontmatter, so a bundle made
 * before it has the same text and `updated`. Every lifecycle operation gives the pages whose state it changes a later `lifecycle_at`:
 * the bundle's state, also the fields it no longer has, is taken only with a later one.
 */
function withLiveState(live: WikiPageFrontmatter, incoming: WikiPageFrontmatter): WikiPageFrontmatter {
  const changedAt = (frontmatter: WikiPageFrontmatter): number =>
    frontmatter.lifecycle_at === undefined ? -Infinity : Date.parse(frontmatter.lifecycle_at);
  if (changedAt(incoming) > changedAt(live)) return incoming;
  return { ...incoming, ...Object.fromEntries(STATE_KEYS.map((key) => [key, live[key]])) } as WikiPageFrontmatter;
}

/** A frontmatter as the import compares it: `revision` counts the writes of one device (OMC_WIKI_HISTORY=1) and is not compared. */
function comparableFrontmatter(filename: string, frontmatter: WikiPageFrontmatter): string {
  return serializePage({ filename, frontmatter: { ...frontmatter, revision: undefined }, content: '' });
}

/** The wiki pages of the bundle: written when the live page differs in its body (once masked) or its frontmatter. */
function importWikiElements(projectRoot: string, elements: BundleElement[], dryRun: boolean): Map<string, Outcome> {
  const outcome = new Map<string, Outcome>();
  const toWrite: WikiPage[] = [];
  for (const element of elements) {
    const key = keyOf(element);
    const frontmatter = element.meta.frontmatter as WikiPageFrontmatter;
    const filename = `${element.id}.md`;
    const live = readPage(projectRoot, filename);
    if (live === null) {
      outcome.set(key, 'created');
      toWrite.push({ filename, frontmatter: withLocalRecall(frontmatter, null), content: element.body });
      continue;
    }
    // A live body or frontmatter that masks to the bundle's stays as it is: its private block or secret is not replaced by the masked form.
    const sameBody = maskBundleText(live.content) === element.body;
    const masked = maskValue(live.frontmatter) as WikiPageFrontmatter;
    const sameFrontmatter = comparableFrontmatter(filename, masked) === comparableFrontmatter(filename, withLiveState(masked, withLocalRecall(frontmatter, masked)));
    if (sameBody && sameFrontmatter) {
      outcome.set(key, 'unchanged');
      continue;
    }
    outcome.set(key, 'updated');
    toWrite.push({
      filename,
      frontmatter: sameFrontmatter
        ? live.frontmatter
        : withLiveState(live.frontmatter, keepLocal(live.frontmatter, withLocalRecall(frontmatter, live.frontmatter))),
      content: keepLocal(live.content, element.body),
    });
  }
  if (!dryRun && toWrite.length > 0) {
    withWikiLock(projectRoot, () => {
      for (const page of toWrite) writePageUnsafe(projectRoot, page);
      updateIndexUnsafe(projectRoot);
    });
  }
  return outcome;
}

/** The skill files and the notepad: written when the live file differs once masked, keeping its lines that only masking changed. */
function importFileElements(projectRoot: string, elements: BundleElement[], dryRun: boolean): Map<string, Outcome> {
  const outcome = new Map<string, Outcome>();
  for (const element of elements) {
    const key = keyOf(element);
    const target = element.kind === 'notepad' ? getWorktreeNotepadPath(projectRoot) : skillPathOf(projectRoot, element.meta.location);
    const live = existsSync(target) ? readFileSync(target, 'utf8') : null;
    const next = live === null ? element.body : keepLocal(live, element.body);
    if (next === live) {
      outcome.set(key, 'unchanged');
      continue;
    }
    outcome.set(key, live === null ? 'created' : 'updated');
    if (!dryRun) {
      mkdirSync(dirname(target), { recursive: true });
      atomicWriteFileSync(target, next);
      // The file takes the bundle's time for the element, so a later sync compares it as the version it is, not as the time of this import.
      const updated = new Date(element.updated);
      if (!Number.isNaN(updated.getTime())) utimesSync(target, updated, updated);
    }
  }
  return outcome;
}

/**
 * The observations and summaries: a row is added unless the store already has one with the same fields. Without an observation store
 * they are skipped with a warning; a dry run with no events database yet plans them into an empty store.
 */
function importEventElements(omcRoot: string, elements: BundleElement[], dryRun: boolean, warnings: string[]): Map<string, Outcome> {
  const outcome = new Map<string, Outcome>();
  if (elements.length === 0) return outcome;
  const reason = observationStoreUnavailableReason();
  if (reason !== null) {
    warnings.push(`${elements.length} observations and summaries were not imported: ${reason}`);
    return outcome;
  }
  const db = openEvents(omcRoot, { create: !dryRun });
  if (db === null) {
    for (const element of elements) outcome.set(keyOf(element), 'created');
    return outcome;
  }
  try {
    const rowKey = (kind: string, fields: unknown[]) => `${kind}\n${JSON.stringify(maskValue(fields))}`;
    // The live rows are compared masked, as the bundle carries them.
    const live = new Set<string>([
      ...observationRows(db, EVENT_ROW_LIMIT).map((row) => rowKey('observation', [row.session, row.ts, row.type, row.title, row.narrative])),
      ...summaryRows(db, EVENT_ROW_LIMIT).map((row) => rowKey('summary', [row.session, row.ts, row.investigated, row.learned, row.completed, row.notes])),
    ]);
    for (const element of elements) {
      const meta = element.meta;
      const fields = element.kind === 'observation'
        ? [meta.session, meta.ts, meta.type, meta.title, element.body]
        : [meta.session, meta.ts, meta.investigated, meta.learned, meta.completed, meta.notes];
      if (live.has(rowKey(element.kind, fields))) {
        outcome.set(keyOf(element), 'unchanged');
        continue;
      }
      outcome.set(keyOf(element), 'created');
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
      live.add(rowKey(element.kind, fields));
    }
  } finally {
    closeEvents(db);
  }
  return outcome;
}

/**
 * The digest of every element the project holds now, by key: what a prune compares with the journal. The text is not masked, so a secret
 * or a private block added after the import counts as a change.
 */
async function localDigests(projectRoot: string): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  for (const element of await collectElements(projectRoot, { events: false, masked: false })) digests.set(keyOf(element), sha256(element.body));
  return digests;
}

/**
 * Removes the stale elements an import created. An element whose text changed since that import is spared. Returns how many were
 * removed and the keys that were spared.
 */
async function removeStaleElements(projectRoot: string, stale: JournalEntry[]): Promise<{ removed: number; spared: Set<string> }> {
  const digests = await localDigests(projectRoot);
  const spared = new Set<string>();
  const removable = stale.filter((entry) => {
    const digest = digests.get(keyOf(entry));
    if (digest === undefined) return false;
    if (digest !== entry.sha) {
      spared.add(keyOf(entry));
      return false;
    }
    return true;
  });
  let removed = 0;
  const memoryStale = removable.filter((entry) => entry.kind === 'note' || entry.kind === 'directive');
  if (memoryStale.length > 0 && existsSync(getMemoryPath(projectRoot))) {
    removed += await withProjectMemoryLock(projectRoot, async () => {
      const memory = await loadProjectMemory(projectRoot);
      if (!memory) return 0;
      let count = 0;
      for (const entry of memoryStale) {
        if (entry.kind === 'note') {
          const before = memory.customNotes.length;
          memory.customNotes = memory.customNotes.filter((note) => noteElementId(note) !== entry.id);
          count += before - memory.customNotes.length;
        } else {
          const before = memory.userDirectives.length;
          memory.userDirectives = memory.userDirectives.filter((directive) => directiveBundleId(directive) !== entry.id);
          count += before - memory.userDirectives.length;
        }
      }
      if (count > 0) await saveProjectMemory(projectRoot, memory);
      return count;
    });
  }
  for (const entry of removable) {
    if (entry.kind === 'wiki' && deletePage(projectRoot, `${entry.id}.md`)) removed++;
    if (entry.kind === 'skill') {
      const target = skillPathOf(projectRoot, entry.location);
      if (existsSync(target)) {
        unlinkSync(target);
        removed++;
      }
    }
  }
  return { removed, spared };
}

/**
 * Why a bundle cannot be read as elements: a malformed concept, a skill location outside the skill folders, or a wiki page without
 * frontmatter. Undefined when it can be read. The sync checks this before it writes any conflict copy.
 */
export function unreadableReason(files: Map<string, string>): string | undefined {
  try {
    const elements = elementsOf(files);
    for (const element of elements) if (element.kind === 'skill') skillSegmentsOf(element.meta.location);
    const unframed = elements.find((element) => element.kind === 'wiki' && !element.meta.frontmatter);
    return unframed ? `wiki page ${unframed.id} has no frontmatter` : undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Imports a bundle into the project. Returns the report; the CLI prints it. Every check that can refuse the bundle, or part of it, runs
 * before the first write, so a refused import leaves the project as it was.
 */
export async function importMemoryBundle(options: ImportOptions): Promise<ImportReport> {
  const { projectRoot, files } = options;
  const dryRun = options.dryRun === true;
  const lint = lintBundle(files);
  const empty = { written: 0, unchanged: 0, wouldWrite: 0, removed: null, warnings: [] as string[], lint };
  if (lint.code === 2) {
    const critical = lint.issues.filter((issue) => issue.severity === 'critical').map((issue) => `${issue.code} ${issue.path}`);
    return { ...empty, code: 2, refused: `bundle refused by lint: ${critical.join('; ')}` };
  }

  const unreadable = unreadableReason(files);
  if (unreadable !== undefined) return { ...empty, code: 2, refused: `bundle unreadable: ${unreadable}` };
  const elements = elementsOf(files);

  const root = rootIndexData(files);
  const bundleId = typeof root?.bundle_id === 'string' ? root.bundle_id : '';
  const omcRoot = getOmcRoot(projectRoot);
  const warnings: string[] = [];
  // A skill whose location goes through a symbolic link is skipped with a warning before anything is written; the rest of the bundle imports.
  const writable = elements.filter((element) => {
    if (element.kind !== 'skill') return true;
    try {
      skillPathOf(projectRoot, element.meta.location);
      return true;
    } catch (error) {
      warnings.push(`skill ${String(element.meta.location)} was not imported: ${(error as Error).message}`);
      return false;
    }
  });
  const byKind = (kinds: string[]) => writable.filter((element) => kinds.includes(element.kind));
  // Checked before any write, dry run included, so a refused bundle leaves the project and the report alike.
  try {
    assertBundleNotBlacklisted(projectRoot, writable);
  } catch (error) {
    return { ...empty, code: 2, refused: (error as Error).message };
  }

  const outcome = new Map<string, Outcome>();
  const memory = await importMemoryElements(projectRoot, byKind(['note', 'directive']), dryRun);
  if (memory.warning !== undefined) warnings.push(memory.warning);
  for (const [key, value] of memory.outcome) outcome.set(key, value);
  for (const [key, value] of importWikiElements(projectRoot, byKind(['wiki']), dryRun)) outcome.set(key, value);
  for (const [key, value] of importFileElements(projectRoot, byKind(['skill', 'notepad']), dryRun)) outcome.set(key, value);
  for (const [key, value] of importEventElements(omcRoot, byKind(['observation', 'summary']), dryRun, warnings)) outcome.set(key, value);

  const results = [...outcome.values()];
  const written = results.filter((value) => value !== 'unchanged').length;
  const unchanged = results.length - written;
  if (dryRun) return { ...empty, code: warnings.length > 0 ? 1 : 0, written: 0, unchanged, wouldWrite: written, warnings, lint };

  // The journal keeps the elements this import created, and the ones it wrote that it created earlier, with the digest it wrote.
  const journal = readJournal(omcRoot);
  const owned = new Map((journal[bundleId] ?? []).map((entry) => [keyOf(entry), entry] as const));
  for (const element of elements) {
    if (!PRUNABLE.has(element.kind)) continue;
    const key = keyOf(element);
    const how = outcome.get(key);
    if (how === 'created' || (how !== undefined && owned.has(key))) {
      owned.set(key, {
        kind: element.kind,
        id: element.id,
        sha: sha256(element.body),
        ...(element.kind === 'skill' ? { location: String(element.meta.location) } : {}),
      });
    }
  }

  let removed: number | null = null;
  let pruneRefused: string | undefined;
  if (options.prune === true) {
    if (root?.complete !== true) pruneRefused = 'bundle is not complete';
    else if (root.corpus_digest !== corpusDigest(files)) pruneRefused = 'corpus digest does not match the concept files';
    else if (elements.length === 0) pruneRefused = 'bundle has no concepts';
  }
  if (options.prune === true && pruneRefused === undefined) {
    const present = new Set(elements.map(keyOf));
    const stale = [...owned.values()].filter((entry) => PRUNABLE.has(entry.kind) && !present.has(keyOf(entry)));
    const result = await removeStaleElements(projectRoot, stale);
    removed = result.removed;
    for (const entry of stale) {
      if (!result.spared.has(keyOf(entry))) owned.delete(keyOf(entry));
    }
  }
  if (bundleId !== '') writeJournal(omcRoot, { ...journal, [bundleId]: [...owned.values()] });

  return {
    code: pruneRefused !== undefined || warnings.length > 0 ? 1 : 0,
    pruneRefused,
    written,
    unchanged,
    wouldWrite: 0,
    removed,
    warnings,
    lint,
  };
}
