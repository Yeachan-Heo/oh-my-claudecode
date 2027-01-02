/**
 * The memory bundle: the project memory set as OKF concept files, one Markdown file per element, with an index in the root and
 * in every concept folder. A bundle is a directory, or one JSON file that holds the same files (`omc-memory-bundle-json/1`).
 *
 * Concept file layout:
 *   ---
 *   type: "note"
 *   tags: ["omc", "note"]
 *   generated:
 *     by: "omc memory export"
 *     at: "<ISO time>"
 *   omc:
 *     id: "<element id>"
 *     kind: "<element kind>"
 *     content_sha256: "<SHA-256 of the body>"
 *     source_trace: "okf:<bundle id>:<folder>/<element id>"
 *     updated: "<ISO time of the element>"
 *     meta: <one-line JSON with the element fields>
 *   ---
 *   <body>
 *
 * Every frontmatter value is JSON, so the block reads as YAML and parses with JSON.parse per line.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { HistoryRow } from '../../hooks/wiki/history.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';

/** The OKF version the bundle declares in every index. */
export const BUNDLE_OKF_VERSION = '1';

/** Format tag of the one-file JSON form of a bundle. */
export const BUNDLE_JSON_FORMAT = 'omc-memory-bundle-json/1';

export type ElementKind = 'note' | 'directive' | 'wiki' | 'claim' | 'skill' | 'notepad' | 'observation' | 'summary';

/** One element of the memory set: a note, a directive, a wiki page or claim, a skill, the notepad, an observation or a summary. */
export interface BundleElement {
  kind: ElementKind;
  id: string;
  /** ISO time of the element (its own timestamp, or the file time). */
  updated: string;
  /** The text of the element. Its SHA-256 is `content_sha256`. */
  body: string;
  /** The fields needed to write the element back. */
  meta: Record<string, unknown>;
}

/** The folder of each kind. The notepad and the notes share `notes/`; the claims share the wiki folder, and their ids carry a prefix. */
export const KIND_DIR: Record<ElementKind, string> = {
  note: 'notes',
  notepad: 'notes',
  directive: 'directives',
  wiki: 'wiki',
  claim: 'wiki',
  skill: 'skills',
  observation: 'observations',
  summary: 'observations',
};

export const CONCEPT_DIRS: readonly string[] = ['notes', 'directives', 'wiki', 'skills', 'observations'];

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** JSON with the keys of every object in sorted order, so equal values give equal text whatever order they were built in. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, child: unknown) => {
    if (child === null || typeof child !== 'object' || Array.isArray(child)) return child;
    return Object.fromEntries(Object.entries(child as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}

/**
 * The version of an element: its body and meta. Two elements with the same version are the same element. The `revision` of a wiki page
 * counts the writes of one device (OMC_WIKI_HISTORY=1), so it is not part of the version.
 */
export function versionOf(element: Pick<BundleElement, 'body' | 'meta'>): string {
  const frontmatter = element.meta.frontmatter as Record<string, unknown> | undefined;
  const meta = frontmatter === undefined ? element.meta : { ...element.meta, frontmatter: { ...frontmatter, revision: undefined } };
  return sha256(canonicalJson({ body: element.body, meta }));
}

/** The file that marks a bundle folder while it is being written. An interrupted write leaves it, and lint refuses that bundle. */
export const STAGING_MARKER = 'bundle.staging';

/** Whether a bundle path is a concept file: `<folder>/<name>.md` in a concept folder, not an index or the log. */
export function isConceptPath(path: string): boolean {
  const parts = path.split('/');
  return parts.length === 2
    && CONCEPT_DIRS.includes(parts[0])
    && parts[1].endsWith('.md')
    && parts[1] !== 'index.md'
    && parts[1] !== 'log.md';
}

export function renderConcept(element: BundleElement, bundleId: string, at: string): string {
  const header = [
    '---',
    `type: ${JSON.stringify(element.kind)}`,
    `tags: ${JSON.stringify(['omc', element.kind])}`,
    'generated:',
    `  by: ${JSON.stringify('omc memory export')}`,
    `  at: ${JSON.stringify(at)}`,
    'omc:',
    `  id: ${JSON.stringify(element.id)}`,
    `  kind: ${JSON.stringify(element.kind)}`,
    `  content_sha256: ${JSON.stringify(sha256(element.body))}`,
    `  source_trace: ${JSON.stringify(`okf:${bundleId}:${KIND_DIR[element.kind]}/${element.id}`)}`,
    `  updated: ${JSON.stringify(element.updated)}`,
    `  meta: ${JSON.stringify(element.meta)}`,
    '---',
    '',
  ].join('\n');
  return `${header}${element.body}`;
}

/**
 * The text of a bundle file as the bundle reads it. A file whose frontmatter line ends with CRLF was checked out with CRLF line endings, so its
 * lines are read as the LF text they were written as. A file whose frontmatter ends with LF keeps its bytes: a CRLF body from its source stays as it is.
 */
export function bundleText(text: string): string {
  return text.startsWith('---\r\n') ? text.replace(/\r\n/g, '\n') : text;
}

/** Splits a document with a `---` frontmatter block. Throws when the block is missing or not closed. */
function splitFrontmatter(text: string): { block: string; body: string } {
  if (!text.startsWith('---\n')) throw new Error('no frontmatter');
  const end = text.indexOf('\n---\n', 3);
  if (end === -1) throw new Error('frontmatter is not closed');
  return { block: text.slice(4, end), body: text.slice(end + 5) };
}

// The `s` flag lets `.` match U+2028 and U+2029, which JSON.stringify writes as they are and which `.` would not match.
const TOP_LINE = /^([A-Za-z][A-Za-z0-9_-]*):(?: (.*))?$/s;
const NESTED_LINE = /^ {2}([A-Za-z][A-Za-z0-9_-]*): (.*)$/s;

export interface ParsedDocument {
  data: Record<string, unknown>;
  body: string;
}

/** Parses a bundle document. Each value is JSON; a key with no value opens a block of two-space keys. Throws on any malformed line. */
export function parseDocument(text: string): ParsedDocument {
  const { block, body } = splitFrontmatter(bundleText(text));
  const data: Record<string, unknown> = {};
  let nested: Record<string, unknown> | null = null;
  for (const line of block.split('\n')) {
    if (line === '') continue;
    const inner = NESTED_LINE.exec(line);
    if (inner && nested) {
      nested[inner[1]] = JSON.parse(inner[2]);
      continue;
    }
    const top = TOP_LINE.exec(line);
    if (!top) throw new Error(`bad frontmatter line: ${line.slice(0, 40)}`);
    if (top[2] === undefined) {
      nested = {};
      data[top[1]] = nested;
    } else {
      nested = null;
      data[top[1]] = JSON.parse(top[2]);
    }
  }
  return { data, body };
}

function renderIndex(data: Record<string, unknown>, title: string, lines: string[]): string {
  const header = ['---', ...Object.entries(data).map(([key, value]) => `${key}: ${JSON.stringify(value)}`), '---', ''].join('\n');
  return `${header}# ${title}\n\n${lines.map((line) => `- ${line}\n`).join('')}`;
}

/**
 * The SHA-256 of the concept files, by path in sorted order, without their generated time: an export of an unchanged memory set has the
 * same digest. The root index holds it.
 */
export function corpusDigest(files: Map<string, string>): string {
  const hash = createHash('sha256');
  for (const path of [...files.keys()].filter(isConceptPath).sort()) {
    hash.update(`${path}\n${withoutGenerated(files.get(path) ?? '')}\n`);
  }
  return hash.digest('hex');
}

/** The data of the root index, or null when it is missing or unreadable. */
export function rootIndexData(files: Map<string, string>): Record<string, unknown> | null {
  const text = files.get('index.md');
  if (text === undefined) return null;
  try {
    return parseDocument(text).data;
  } catch {
    return null;
  }
}

/**
 * Writes the index of every concept folder, the root index (bundle id, corpus digest, `complete`) and the log, from the concept
 * files in `files`. The bundle id and `complete` come from the options, or else from the root index already present.
 * `teamKeys` is written to the root index as `team_keys` only when the list is not empty; the index it replaces does not keep its keys.
 */
export function refreshBundleIndex(files: Map<string, string>, options: { bundleId?: string; complete?: boolean; teamKeys?: readonly string[] } = {}): void {
  const previous = rootIndexData(files);
  const bundleId = options.bundleId ?? (typeof previous?.bundle_id === 'string' ? previous.bundle_id : undefined);
  if (!bundleId) throw new Error('the bundle has no bundle id');
  const complete = options.complete ?? previous?.complete === true;

  const folders: string[] = [];
  for (const dir of CONCEPT_DIRS) {
    const names = [...files.keys()]
      .filter((path) => isConceptPath(path) && path.startsWith(`${dir}/`))
      .map((path) => path.slice(dir.length + 1))
      .sort();
    if (names.length === 0) {
      files.delete(`${dir}/index.md`);
      continue;
    }
    folders.push(dir);
    files.set(`${dir}/index.md`, renderIndex({ okf_version: BUNDLE_OKF_VERSION, dir }, dir, names));
  }

  const digest = corpusDigest(files);
  const concepts = [...files.keys()].filter(isConceptPath).length;
  files.set('index.md', renderIndex({
    okf_version: BUNDLE_OKF_VERSION,
    bundle_id: bundleId,
    corpus_digest: digest,
    complete,
    concepts,
    ...(options.teamKeys !== undefined && options.teamKeys.length > 0 ? { team_keys: [...options.teamKeys] } : {}),
  }, 'OMC memory bundle', folders.map((dir) => `${dir}/`)));
  files.set('log.md', `# OMC memory log\n\n- ${bundleId}: ${concepts} concepts, corpus_digest ${digest}\n`);
}

/** The text of a file without its `generated` block, so a re-export that changed only the time leaves the file as it is. */
function withoutGenerated(text: string): string {
  return bundleText(text).replace(/generated:\n {2}by: [^\n]*\n {2}at: [^\n]*\n/, '');
}

/** The files of a bundle directory that the bundle manages: concept files, the indexes and the log. */
function managedFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of CONCEPT_DIRS) {
    const folder = join(dir, name);
    if (!existsSync(folder)) continue;
    for (const file of readdirSync(folder)) {
      if (file.endsWith('.md')) found.push(`${name}/${file}`);
    }
  }
  for (const name of ['index.md', 'log.md']) {
    if (existsSync(join(dir, name))) found.push(name);
  }
  return found;
}

/**
 * Writes the bundle into `dir`. A file whose content is unchanged (apart from its generated time) is not touched. Managed files
 * that are no longer in the bundle are removed. On a case-insensitive file system an entry that differs from a file of the bundle only
 * in letter case is the same file: it is removed before the bundle's file is written, so the file keeps the bundle's name.
 */
export function writeBundleDir(dir: string, files: Map<string, string>): { written: number; unchanged: number } {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, STAGING_MARKER), '');
  let written = 0;
  let unchanged = 0;
  const folders = new Map<string, Set<string>>();
  for (const [path, text] of files) {
    const target = join(dir, ...path.split('/'));
    const folder = dirname(target);
    mkdirSync(folder, { recursive: true });
    const name = basename(target);
    const entries = folders.get(folder) ?? new Set(readdirSync(folder));
    folders.set(folder, entries);
    const prefix = path.slice(0, path.length - name.length);
    // Only a file system that reads `name` as an entry spelled otherwise has one file under both names.
    if (!entries.has(name) && existsSync(target)) {
      for (const entry of entries) {
        if (entry.toLowerCase() === name.toLowerCase() && !files.has(prefix + entry)) {
          unlinkSync(join(folder, entry));
          entries.delete(entry);
        }
      }
    }
    // A file that cannot be read is replaced, as a file that differs is.
    const current = entries.has(name) ? readTextOrNull(target) : null;
    if (current !== null && withoutGenerated(current) === withoutGenerated(text)) {
      unchanged++;
      continue;
    }
    atomicWriteFileSync(target, text);
    entries.add(name);
    written++;
  }
  for (const path of managedFiles(dir)) {
    if (!files.has(path)) unlinkSync(join(dir, ...path.split('/')));
  }
  unlinkSync(join(dir, STAGING_MARKER));
  return { written, unchanged };
}

/** The text of a file, or null when it cannot be read. */
function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** An entry of an earlier bundle that readBundleDir could not read, with the reason. */
export interface UnreadableEntry {
  path: string;
  reason: unknown;
}

/** A path that writeBundleDir manages: a file of a concept folder, or the root index or the log. */
function isManagedPath(path: string): boolean {
  const parts = path.split('/');
  if (parts.length === 1) return path === 'index.md' || path === 'log.md';
  return parts.length === 2 && CONCEPT_DIRS.includes(parts[0]) && parts[1].endsWith('.md');
}

/**
 * The warning for an entry of an earlier bundle that cannot be read: it is skipped and not carried. When `files` (the new bundle) is given and
 * writeBundleDir removes the entry's path because the new bundle does not hold it, the warning says it is removed from the bundle.
 */
export function unreadableEntryNote({ path, reason }: UnreadableEntry, files?: Map<string, string>): string {
  const removed = files !== undefined && isManagedPath(path) && !files.has(path);
  const fate = removed ? 'skipped and removed from the bundle' : 'skipped and not carried';
  return `${path}: unreadable in the earlier bundle, ${fate}: ${reason instanceof Error ? reason.message : String(reason)}`;
}

/**
 * Every regular file under a bundle directory, by its path relative to the directory, with '/' separators. An entry that cannot be read throws,
 * unless `unreadable` is given: then it is reported there with its path and left out, and the read goes on.
 */
export function readBundleDir(dir: string, unreadable?: (path: string, reason: unknown) => void): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry);
      const relative = prefix === '' ? entry : `${prefix}/${entry}`;
      try {
        if (statSync(path).isDirectory()) walk(path, relative);
        else files.set(relative, readFileSync(path, 'utf8'));
      } catch (error) {
        if (unreadable === undefined) throw error;
        unreadable(relative, error);
      }
    }
  };
  walk(dir, '');
  return files;
}

/** The one-file JSON form of a bundle: its files by path. */
export function bundleToJson(files: Map<string, string>): string {
  return `${JSON.stringify({ format: BUNDLE_JSON_FORMAT, files: Object.fromEntries(files) }, null, 2)}\n`;
}

/** Reads the one-file JSON form. Throws unless the format tag matches. */
export function bundleFromJson(text: string): Map<string, string> {
  const parsed = JSON.parse(text) as { format?: unknown; files?: unknown };
  if (parsed.format !== BUNDLE_JSON_FORMAT || parsed.files === null || typeof parsed.files !== 'object') {
    throw new Error(`not a memory bundle JSON file (expected ${BUNDLE_JSON_FORMAT})`);
  }
  return new Map(Object.entries(parsed.files as Record<string, string>));
}

/** Reads the concept files of a bundle into elements. Throws on the first malformed concept. */
export function elementsOf(files: Map<string, string>): BundleElement[] {
  const elements: BundleElement[] = [];
  for (const path of [...files.keys()].filter(isConceptPath).sort()) {
    const { data, body } = parseDocument(files.get(path) ?? '');
    const omc = data.omc as Record<string, unknown> | undefined;
    if (!omc || typeof omc.id !== 'string' || typeof omc.kind !== 'string' || !(omc.kind in KIND_DIR)) {
      throw new Error(`${path}: no omc block`);
    }
    elements.push({
      kind: omc.kind as ElementKind,
      id: omc.id,
      updated: typeof omc.updated === 'string' ? omc.updated : '',
      body,
      meta: (omc.meta && typeof omc.meta === 'object' ? omc.meta : {}) as Record<string, unknown>,
    });
  }
  return elements;
}

/**
 * A row of a wiki page's stored history, as a bundle carries it in `meta.history` (with includeHistory), oldest first. `text` is the version's
 * bytes as the history stores them, masked. A marker row has no text: it stands for the versions the history folded out.
 */
export type BundleHistoryEntry = Omit<HistoryRow, 'sha256'> & { text?: string };

/** The fields of a history row that a bundle carries. No sha256: an import computes it from the bytes it writes. */
export function historyRowOf(row: Omit<HistoryRow, 'sha256'>): Omit<HistoryRow, 'sha256'> {
  return {
    revision: row.revision,
    recordedAt: row.recordedAt,
    supersededAt: row.supersededAt,
    ...(row.op !== undefined ? { op: row.op } : {}),
    ...(row.requestId !== undefined ? { requestId: row.requestId } : {}),
    ...(row.archived === true ? { archived: true as const } : {}),
    ...(row.merged !== undefined ? { merged: row.merged } : {}),
    ...(row.archivedRevisions !== undefined ? { archivedRevisions: row.archivedRevisions } : {}),
  };
}

const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

function invalidHistory(id: string, field: string): Error {
  return new Error(`wiki page ${id} has a history row with an invalid ${field}`);
}

/** The revisions of a history row: each one a positive integer. */
function revisionsOf(value: unknown, id: string): number[] {
  if (!Array.isArray(value)) throw invalidHistory(id, 'archivedRevisions');
  const revisions: number[] = [];
  for (const item of value as unknown[]) {
    if (!isRevision(item)) throw invalidHistory(id, 'archivedRevisions');
    revisions.push(item);
  }
  return revisions;
}

/** The range of a marker row: positive integers, `from` not above `to`. */
function rangeOf(value: unknown, id: string): { from: number; to: number } {
  if (typeof value === 'object' && value !== null) {
    const { from, to } = value as Record<string, unknown>;
    if (isRevision(from) && isRevision(to) && from <= to) return { from, to };
  }
  throw invalidHistory(id, 'merged range');
}

/** One history row, checked field by field. Throws naming the wiki page and the field it cannot restore. */
function entryOf(value: unknown, id: string): BundleHistoryEntry {
  if (typeof value !== 'object' || value === null) throw invalidHistory(id, 'row');
  const { revision, recordedAt, supersededAt, op, requestId, archived, merged, archivedRevisions, text } = value as Record<string, unknown>;
  if (!isRevision(revision)) throw invalidHistory(id, 'revision');
  if (typeof recordedAt !== 'string' || typeof supersededAt !== 'string') throw invalidHistory(id, 'time');
  if (op !== undefined && typeof op !== 'string') throw invalidHistory(id, 'op');
  if (requestId !== undefined && typeof requestId !== 'string') throw invalidHistory(id, 'requestId');
  if (archived !== undefined && archived !== true) throw invalidHistory(id, 'archived');
  // A marker row stands for versions the history folded out, so it has no text; a stored version has its text.
  if (merged !== undefined ? text !== undefined : typeof text !== 'string') throw invalidHistory(id, 'text');
  return {
    revision,
    recordedAt,
    supersededAt,
    ...(typeof op === 'string' ? { op } : {}),
    ...(typeof requestId === 'string' ? { requestId } : {}),
    ...(archived === true ? { archived: true as const } : {}),
    ...(merged !== undefined ? { merged: rangeOf(merged, id) } : {}),
    ...(archivedRevisions !== undefined ? { archivedRevisions: revisionsOf(archivedRevisions, id) } : {}),
    ...(typeof text === 'string' ? { text } : {}),
  };
}

/**
 * The stored versions of a wiki page element, oldest first; undefined when the element carries none. Throws when `meta.history` is not a list
 * of rows that can be restored: a revision that is not a positive integer or not above the one before, a field of the wrong kind, or a stored
 * version without its text.
 */
export function historyOf(element: BundleElement): BundleHistoryEntry[] | undefined {
  const value: unknown = element.meta.history;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`wiki page ${element.id} has a history that is not a list`);
  const rows: unknown[] = value;
  const entries: BundleHistoryEntry[] = [];
  let previous = 0;
  for (const row of rows) {
    const entry = entryOf(row, element.id);
    if (entry.revision <= previous) throw new Error(`wiki page ${element.id} has its history out of order`);
    previous = entry.revision;
    entries.push(entry);
  }
  return entries;
}
