/**
 * Collects the memory set of a project into bundle elements: the custom notes and user directives of the project memory, the wiki
 * pages, the project skills, the notepad, and (with the events database) the observations and summaries.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { directiveId } from '../../hooks/project-memory/directive-lifecycle.js';
import { loadProjectMemory } from '../../hooks/project-memory/storage.js';
import type { CustomNote, UserDirective } from '../../hooks/project-memory/types.js';
import { readAllPages } from '../../hooks/wiki/storage.js';
import type { WikiPage } from '../../hooks/wiki/types.js';
import { getOmcRoot, getWorktreeNotepadPath } from '../../lib/worktree-paths.js';
import { localOmcPath } from '../../../scripts/lib/state-root.mjs';
import {
  closeEvents,
  observationRows,
  openEvents,
  sanitizeText,
  summaryRows,
} from '../../../scripts/lib/observation-store.mjs';
import { type BundleElement, KIND_DIR, renderConcept, refreshBundleIndex, sha256 } from './bundle.js';

/** Observations and summaries read from the events database in one export. */
const EVENT_ROW_LIMIT = 100_000;

/** The ISO time of a stored time (epoch milliseconds or an ISO string); the epoch when it cannot be read. */
export function isoOf(value: unknown): string {
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date(0).toISOString();
}

/**
 * A note's id is derived from its time, category and text, so two notes never share an id. A changed note is a new element; an import
 * with prune removes the old one.
 */
export function noteId(entry: Pick<CustomNote, 'timestamp' | 'category' | 'content'>): string {
  return `note-${sha256(`${entry.timestamp}\n${entry.category}\n${entry.content}`).slice(0, 12)}`;
}

export function directiveElementId(directive: UserDirective): string {
  return `dir-${directiveId(directive).replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

function noteElement(entry: CustomNote): BundleElement {
  return {
    kind: 'note',
    id: noteId(entry),
    updated: isoOf(entry.timestamp),
    body: entry.content,
    meta: { timestamp: entry.timestamp, source: entry.source, category: entry.category },
  };
}

function directiveElement(directive: UserDirective): BundleElement {
  return {
    kind: 'directive',
    id: directiveElementId(directive),
    updated: isoOf(directive.timestamp),
    body: directive.directive,
    meta: { ...directive },
  };
}

function wikiElement(page: WikiPage): BundleElement {
  return {
    kind: 'wiki',
    id: page.filename.replace(/\.md$/, ''),
    updated: isoOf(page.frontmatter.updated),
    body: page.content,
    meta: { frontmatter: page.frontmatter },
  };
}

function fileTime(path: string): string {
  return statSync(path).mtime.toISOString();
}

function skillElements(projectRoot: string): BundleElement[] {
  const dir = localOmcPath(projectRoot, 'skills');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      return { kind: 'skill', id: name.replace(/\.md$/, ''), updated: fileTime(path), body: readFileSync(path, 'utf8'), meta: {} };
    });
}

function notepadElement(projectRoot: string): BundleElement | null {
  const path = getWorktreeNotepadPath(projectRoot);
  if (!existsSync(path)) return null;
  return { kind: 'notepad', id: 'notepad', updated: fileTime(path), body: readFileSync(path, 'utf8'), meta: {} };
}

function observationElements(omcRoot: string): BundleElement[] {
  const db = openEvents(omcRoot, { create: false });
  if (!db) return [];
  try {
    const observations: BundleElement[] = observationRows(db, EVENT_ROW_LIMIT).map((row) => ({
      kind: 'observation' as const,
      id: `obs-${row.id}`,
      updated: isoOf(row.ts),
      body: row.narrative,
      meta: { session: row.session, ts: row.ts, type: row.type, title: row.title, files: row.files, concepts: row.concepts },
    }));
    const summaries: BundleElement[] = summaryRows(db, EVENT_ROW_LIMIT).map((row) => ({
      kind: 'summary' as const,
      id: `sum-${row.id}`,
      updated: isoOf(row.ts),
      body: [
        '## Investigated', row.investigated, '', '## Learned', row.learned, '', '## Completed', row.completed, '', '## Notes', row.notes, '',
      ].join('\n'),
      meta: {
        session: row.session,
        ts: row.ts,
        investigated: row.investigated,
        learned: row.learned,
        completed: row.completed,
        notes: row.notes,
      },
    }));
    return [...observations, ...summaries];
  } finally {
    closeEvents(db);
  }
}

/** The text fields of an element with secrets masked, at any depth of its meta. */
function maskValue(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeText(value);
  if (Array.isArray(value)) return value.map(maskValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, maskValue(child)]));
  }
  return value;
}

export function maskElement(element: BundleElement): BundleElement {
  return { ...element, body: sanitizeText(element.body), meta: maskValue(element.meta) as Record<string, unknown> };
}

/** Every element of the memory set of `projectRoot`, masked. Order: notes, directives, wiki, skills, notepad, observations. */
export async function collectElements(projectRoot: string): Promise<BundleElement[]> {
  const memory = await loadProjectMemory(projectRoot);
  const pages = await readAllPages(projectRoot);
  const notepad = notepadElement(projectRoot);
  return [
    ...(memory?.customNotes ?? []).map(noteElement),
    ...(memory?.userDirectives ?? []).map(directiveElement),
    ...pages.map(wikiElement),
    ...skillElements(projectRoot),
    ...(notepad ? [notepad] : []),
    ...observationElements(getOmcRoot(projectRoot)),
  ].map(maskElement);
}

/**
 * The bundle files of the memory set of `projectRoot`: one concept file per element, the indexes and the log. Element ids are
 * unique within their folder; a repeated id gets a numeric suffix.
 */
export async function buildMemoryBundle(options: { projectRoot: string; bundleId: string; now?: Date }): Promise<Map<string, string>> {
  const at = (options.now ?? new Date()).toISOString();
  const files = new Map<string, string>();
  for (const element of await collectElements(options.projectRoot)) {
    const dir = KIND_DIR[element.kind];
    let id = element.id;
    for (let n = 2; files.has(`${dir}/${id}.md`); n++) id = `${element.id}-${n}`;
    files.set(`${dir}/${id}.md`, renderConcept({ ...element, id }, options.bundleId, at));
  }
  refreshBundleIndex(files, { bundleId: options.bundleId, complete: true });
  return files;
}
