/**
 * Wiki Storage
 *
 * File I/O layer for the LLM Wiki knowledge base.
 * All write operations go through a wiki-wide mutex (withWikiLock)
 * to prevent concurrent corruption.
 *
 * Storage layout:
 *   .omc/wiki/
 *   ├── index.md      (auto-maintained catalog)
 *   ├── log.md         (append-only operation chronicle)
 *   ├── page-slug.md   (knowledge pages)
 *   └── ...
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, mkdirSync } from 'fs';
import { createRequire } from 'module';
import { dirname, join, resolve, sep } from 'path';
import type * as Yaml from 'yaml';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { enqueuePublish } from '../../features/memory-publish/queue.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { escapeYamlString, splitFlowSequenceItems, stripLeadingUtf8Bom, unescapeYamlString, unquoteYamlScalar } from '../../utils/frontmatter.js';
import {
  type WikiImportedFrom,
  type WikiPage,
  type WikiPageFrontmatter,
  type WikiLifecycle,
  type WikiLogEntry,
  type WikiOrigin,
  type WikiRelation,
  WIKI_SCHEMA_VERSION,
} from './types.js';
import {
  appendSnapshotUnsafe,
  historyEnabled,
  readHistoryRows,
  recordedSince,
  removeCurrentHistoryUnsafe,
  revisionAfterRows,
} from './history.js';

// ============================================================================
// Constants
// ============================================================================

const WIKI_DIR = 'wiki';
const INDEX_FILE = 'index.md';
const LOG_FILE = 'log.md';
const ENVIRONMENT_FILE = 'environment.md';
/** Graph schema. */
export const SCHEMA_FILE = 'SCHEMA.md';
const RESERVED_FILES = new Set([INDEX_FILE, LOG_FILE, ENVIRONMENT_FILE, SCHEMA_FILE]);

/** True for a file name that holds a wiki page: a `.md` file that is not reserved. */
export function isPageFilename(filename: string): boolean {
  return filename.endsWith('.md') && !RESERVED_FILES.has(filename);
}

/**
 * Whether filename is the graph schema file. SCHEMA.md is. A name that differs only in case is the same file on Windows
 * and default macOS file systems, so it is refused too there. On a case-sensitive file system it is a page of its own,
 * and stays one: the check compares the files, not the names.
 */
function isSchemaFile(wikiDir: string, filename: string): boolean {
  if (filename === SCHEMA_FILE) return true;
  if (filename.toLowerCase() !== SCHEMA_FILE.toLowerCase()) return false;
  return isSameFile(join(wikiDir, SCHEMA_FILE), join(wikiDir, filename));
}

/** Whether two paths name the same file: the same device and inode. False when either cannot be read. */
export function isSameFile(first: string, second: string): boolean {
  try {
    const a = statSync(first);
    const b = statSync(second);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

// ============================================================================
// Path helpers
// ============================================================================

/**
 * The global library: a wiki in its own directory (globalWikiDir in memory-index.ts), not in the .omc of a project. `project`
 * is the project root the writes come from, or null for a directory in no project; it is not a wiki, only the project whose
 * blacklist applies to those writes.
 */
export interface GlobalWiki {
  readonly wikiDir: string;
  readonly project: string | null;
}

/** Where a wiki is: the .omc of a project root, or the global library. */
export type WikiRoot = string | GlobalWiki;

/**
 * The project whose rules apply to writes into a wiki: the root itself, or the project a global write comes from. Null for a
 * global write from a directory in no project.
 */
export function projectOfWiki(root: WikiRoot): string | null {
  return typeof root === 'string' ? root : root.project;
}

/**
 * The .omc directory of a project root that holds its wiki. With OMC_MEMORY=1 it is the memory location, which refuses a home
 * directory and a filesystem root by throwing; otherwise it is getOmcRoot.
 */
function wikiOmcRoot(root: string): string {
  if (!memorySwitch('memory', process.env)) return getOmcRoot(root);
  const location = resolveMemoryLocation(root, process.env);
  if (!location.ok) throw new Error(`Memory location refused: ${location.reason}`);
  return location.omcRoot;
}

/** The .omc directory and the wiki directory of a wiki root. */
function wikiLocationOf(root: WikiRoot): { omcRoot: string; wikiDir: string } {
  if (typeof root !== 'string') return { omcRoot: dirname(root.wikiDir), wikiDir: root.wikiDir };
  const omcRoot = wikiOmcRoot(root);
  return { omcRoot, wikiDir: join(omcRoot, WIKI_DIR) };
}

/** Get the wiki directory path. */
export function getWikiDir(root: WikiRoot): string {
  return wikiLocationOf(root).wikiDir;
}

/** Make sure <omcRoot>/.gitignore ignores the wiki/ directory. Existing lines are kept; a second call adds nothing. */
export function ensureWikiGitignore(omcRoot: string): void {
  const gitignorePath = join(omcRoot, '.gitignore');
  if (!existsSync(gitignorePath)) {
    atomicWriteFileSync(gitignorePath, 'wiki/\n');
    return;
  }
  const content = readFileSync(gitignorePath, 'utf-8');
  if (!content.includes('wiki/')) {
    atomicWriteFileSync(gitignorePath, content.trimEnd() + '\nwiki/\n');
  }
}

/** Ensure wiki directory exists and is git-ignored. */
export function ensureWikiDir(root: WikiRoot): string {
  const { omcRoot, wikiDir } = wikiLocationOf(root);
  if (!existsSync(wikiDir)) {
    mkdirSync(wikiDir, { recursive: true });
  }
  ensureWikiGitignore(omcRoot);
  return wikiDir;
}

// ============================================================================
// Mutation Boundary
// ============================================================================

export interface WikiLockOptions {
  /** Maximum time to wait for the wiki lock. Ordinary callers retain the existing 5s default. */
  timeoutMs?: number;
  /** Optional absolute deadline for worker-owned work. */
  deadlineAt?: number;
}

/**
 * Execute a function under the wiki-wide file lock.
 * All write operations MUST go through this boundary.
 *
 * Uses synchronous file lock (withFileLockSync) because wiki operations
 * are called from sync hook contexts (notepad pattern).
 */
export function withWikiLock<T>(root: WikiRoot, fn: () => T, options?: WikiLockOptions): T {
  const wikiDir = ensureWikiDir(root);
  const lockPath = lockPathFor(join(wikiDir, '.wiki-lock'));
  const remainingMs = options?.deadlineAt === undefined
    ? undefined
    : Math.max(0, options.deadlineAt - Date.now());
  const timeoutMs = Math.min(options?.timeoutMs ?? 5_000, remainingMs ?? Infinity);
  return withFileLockSync(lockPath, fn, { timeoutMs, retryDelayMs: 50 });
}

// ============================================================================
// Frontmatter Parsing
// ============================================================================

/** A YAML boolean as people write it by hand: true, True, yes or on. */
function isYamlTrue(value: string | undefined): boolean {
  return value !== undefined && /^(true|yes|on)$/i.test(value);
}

/**
 * Parse YAML frontmatter from markdown content.
 * Expects content starting with `---\n...\n---\n`.
 */
export function parseFrontmatter(raw: string): { frontmatter: WikiPageFrontmatter; content: string } | null {
  // Drop a leading UTF-8 BOM and normalize CRLF to LF so files saved by
  // Windows editors are still parseable
  const normalized = stripLeadingUtf8Bom(raw).replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return null;

  const yamlBlock = match[1];
  const content = match[2];

  try {
    const fm = parseSimpleYaml(knownFrontmatterLines(yamlBlock));
    const blockLists = readBlockLists(yamlBlock);
    const unreadable = (key: string): boolean => blockLists.get(key) === null;
    const listValue = (key: string, value: string | undefined): string[] => {
      if (unreadable(key)) return unreadableList();
      return blockLists.get(key) ?? parseYamlArray(value);
    };
    const relations = relationsReadable(yamlBlock) ? parseRelations(fm.relations) : null;
    const aliases = listValue('aliases', fm.aliases);
    const mergedFrom = listValue('merged_from', fm.merged_from);
    const supersedes = listValue('supersedes', fm.supersedes);
    const conflictWith = listValue('conflict_with', fm.conflict_with);
    const aboutLine = singleLineValue(yamlBlock, 'about');
    const aboutClaimed = blockLists.has('about') || /^\[.*\]$/.test(aboutLine ?? '');
    // A scalar `about` is not read as a list: its raw lines are kept, as for an unreadable list.
    const aboutRaw = !aboutClaimed && fm.about !== undefined;
    const about = aboutClaimed ? listValue('about', fm.about) : aboutRaw ? unreadableList() : [];
    // evidence, origin and about are claimed only in the forms the serializer writes; other spellings stay raw lines.
    const evidenceLine = singleLineValue(yamlBlock, 'evidence');
    const evidence = fm.evidence && evidenceLine !== undefined && !/^[|>[{]/.test(evidenceLine) ? fm.evidence : undefined;
    const origin = singleLineValue(yamlBlock, 'origin') === undefined ? undefined : ORIGIN_VALUES.find(value => value === fm.origin);
    // A repeated imported_from key keeps all its lines raw, as an unreadable relations line does.
    const importedFromLines = yamlBlock.split('\n').filter(line => topLevelKey(line) === 'imported_from').length;
    const importedFrom = importedFromLines <= 1 ? parseImportedFrom(singleLineValue(yamlBlock, 'imported_from')) : null;
    const revision = Number(fm.revision);
    const lifecycle = LIFECYCLE_VALUES.find(value => value === fm.lifecycle);
    const claimed = new Set(KNOWN_FRONTMATTER_KEYS);
    if (relations === null) claimed.delete('relations');
    // A value this version cannot read stays a raw line, so the next write keeps it.
    if (lifecycle === undefined) claimed.delete('lifecycle');
    if (!(Number.isInteger(revision) && revision > 0)) claimed.delete('revision');
    for (const key of ['superseded_by', 'valid_from', 'valid_until', 'lifecycle_at', 'lifecycle_reason'] as const) {
      if (!fm[key]) claimed.delete(key);
    }
    // A block list this version cannot read keeps its raw lines, so the next write keeps them.
    for (const key of BLOCK_LIST_KEYS) {
      if (unreadable(key)) claimed.delete(key);
    }
    if (!aboutClaimed) claimed.delete('about');
    if (origin === undefined) claimed.delete('origin');
    if (evidence === undefined) claimed.delete('evidence');
    if (importedFrom === null) claimed.delete('imported_from');
    const extra = unknownFrontmatterLines(yamlBlock, claimed);
    const frontmatter: WikiPageFrontmatter = {
      title: String(fm.title || ''),
      tags: listValue('tags', fm.tags),
      created: String(fm.created || new Date().toISOString()),
      // A page without an updated line was last changed when it was created; no later time is made up for it.
      updated: String(fm.updated || fm.created || new Date().toISOString()),
      sources: listValue('sources', fm.sources),
      links: listValue('links', fm.links),
      category: (fm.category || 'reference') as WikiPageFrontmatter['category'],
      confidence: (fm.confidence || 'medium') as WikiPageFrontmatter['confidence'],
      schemaVersion: Number(fm.schemaVersion) || WIKI_SCHEMA_VERSION,
      ...(aliases.length > 0 || unreadable('aliases') ? { aliases } : {}),
      ...(relations && relations.length > 0 ? { relations } : {}),
      ...(mergedFrom.length > 0 || unreadable('merged_from') ? { merged_from: mergedFrom } : {}),
      ...(Number.isInteger(revision) && revision > 0 ? { revision } : {}),
      ...(lifecycle ? { lifecycle } : {}),
      ...(fm.superseded_by ? { superseded_by: fm.superseded_by } : {}),
      ...(supersedes.length > 0 || unreadable('supersedes') ? { supersedes } : {}),
      ...(fm.valid_from ? { valid_from: fm.valid_from } : {}),
      ...(fm.valid_until ? { valid_until: fm.valid_until } : {}),
      ...(fm.lifecycle_at ? { lifecycle_at: fm.lifecycle_at } : {}),
      ...(fm.lifecycle_reason ? { lifecycle_reason: fm.lifecycle_reason } : {}),
      ...(isYamlTrue(fm.conflicted) ? { conflicted: true } : {}),
      ...(conflictWith.length > 0 || unreadable('conflict_with') ? { conflict_with: conflictWith } : {}),
      ...(isYamlTrue(fm.recall) ? { recall: true } : {}),
      ...(fm.recall_summary ? { recall_summary: fm.recall_summary } : {}),
      ...(origin ? { origin } : {}),
      ...(evidence ? { evidence } : {}),
      ...(about.length > 0 || unreadable('about') || aboutRaw ? { about } : {}),
      ...(importedFrom ? { imported_from: importedFrom } : {}),
      ...(extra.length > 0 ? { extra } : {}),
    };
    return { frontmatter, content };
  } catch {
    return null;
  }
}

/** Frontmatter keys this version reads and writes; any other key is kept as a raw line in `extra`. */
const KNOWN_FRONTMATTER_KEYS = new Set([
  'title', 'tags', 'created', 'updated', 'sources', 'links', 'category', 'confidence', 'schemaVersion',
  'aliases', 'relations', 'merged_from',
  'revision', 'lifecycle', 'superseded_by', 'supersedes', 'valid_from', 'valid_until', 'lifecycle_at', 'lifecycle_reason',
  'conflicted', 'conflict_with', 'recall', 'recall_summary', 'origin', 'evidence', 'about', 'imported_from',
]);

const LIFECYCLE_VALUES: readonly WikiLifecycle[] = ['active', 'superseded', 'withdrawn'];
const ORIGIN_VALUES: readonly WikiOrigin[] = ['owner', 'agent', 'imported', 'team'];

/**
 * Parse the relations line: one JSON array, which is also valid YAML flow style.
 * Returns null when the value is not a list of relations, so the line is kept as raw text.
 */
function parseRelations(value: string | undefined): WikiRelation[] | null {
  if (value === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every(isWikiRelation) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Whether every relations line of the block reads as a list of relations. The parser takes the last such line, so a readable
 * line after an unreadable one would make the unreadable line look claimed, and a write would drop it. One unreadable line
 * therefore makes the whole key unreadable, and all its lines stay raw.
 */
function relationsReadable(yamlBlock: string): boolean {
  return yamlBlock.split('\n')
    .filter(line => topLevelKey(line) === 'relations')
    .every(line => parseRelations(parseSimpleYaml(line).relations) !== null);
}

/**
 * Parse the imported_from line: one JSON object. Returns null when the value is not a record this version reads, so the line is
 * kept as raw text.
 */
function parseImportedFrom(value: string | undefined): WikiImportedFrom | null {
  if (value === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isWikiImportedFrom(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The text fields an imported_from record may name; each must be text when present. */
const IMPORTED_FROM_TEXT_KEYS = [
  'subtype', 'created_at', 'valid_from', 'source', 'superseded_by', 'source_digest', 'page_digest',
] as const;

/** Whether a parsed imported_from value has the fields this version names, each of the right type. Other fields are kept. */
function isWikiImportedFrom(value: unknown): value is WikiImportedFrom {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const confidence = record.confidence;
  const edges = record.edges;
  return ['system', 'id', 'layer'].every(key => typeof record[key] === 'string')
    && IMPORTED_FROM_TEXT_KEYS.every(key => record[key] === undefined || typeof record[key] === 'string')
    && (confidence === undefined || isFiniteNumber(confidence))
    && (edges === undefined || (Array.isArray(edges) && edges.every(isEdgeRecord)));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A link of the source entry: an object whose every value is text or a finite number. */
function isEdgeRecord(value: unknown): value is Record<string, string | number> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.values(value).every(item => typeof item === 'string' || isFiniteNumber(item));
}

function isWikiRelation(value: unknown): value is WikiRelation {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return ['rel', 'to', 'source', 'evidence'].every(key => typeof record[key] === 'string');
}

/** The top-level key a frontmatter line names, or undefined for a nested or unnamed line. */
function topLevelKey(line: string): string | undefined {
  return /^([A-Za-z_][\w-]*)\s*:/.exec(line)?.[1];
}

/**
 * The lines parseSimpleYaml reads: the top-level lines of known keys. Nested lines are never read as keys, so a nested
 * `title:` under `about` or `evidence` cannot override the real title. Lists are read from the whole block by readBlockLists.
 */
function knownFrontmatterLines(yamlBlock: string): string {
  return yamlBlock.split('\n')
    .filter(line => {
      const key = topLevelKey(line);
      return key !== undefined && KNOWN_FRONTMATTER_KEYS.has(key);
    })
    .join('\n');
}

/**
 * The raw value written on the last top-level line of `key`, when nothing indented sits below that line. Undefined when
 * the key is absent or has nested lines (a block scalar, a block list, a nested map).
 */
function singleLineValue(yamlBlock: string, key: string): string | undefined {
  const lines = yamlBlock.split('\n');
  const index = lines.map(topLevelKey).lastIndexOf(key);
  if (index === -1) return undefined;
  for (let next = index + 1; next < lines.length; next++) {
    if (lines[next].trim() === '') continue;
    if (/^\s/.test(lines[next])) return undefined;
    break;
  }
  return lines[index].slice(lines[index].indexOf(':') + 1).trim();
}

/**
 * The raw lines an unknown key holds in `extra`: every key line named `key` and the lines below it up to the next line that
 * ends a block. A write that replaces the key drops these lines, so an ingest reports them.
 */
export function rawLinesOf(extra: readonly string[], key: string): string[] {
  const keyLine = new RegExp(`^${key}\\s*:`);
  const lines: string[] = [];
  let inKey = false;
  for (const line of extra) {
    if (keyLine.test(line)) inKey = true;
    else if (BLOCK_LIST_BOUNDARY.test(line)) inKey = false;
    if (inKey) lines.push(line);
  }
  return lines;
}

/**
 * Raw lines of the frontmatter keys that are not in `claimed`, in file order. A blank line inside such a key's block is
 * content (a block scalar keeps it), so it is kept; the blank lines after the block's last line are not part of it.
 */
function unknownFrontmatterLines(yamlBlock: string, claimed: Set<string>): string[] {
  const lines: string[] = [];
  let inUnknownKey = false;
  let blanks: string[] = [];
  for (const line of yamlBlock.split('\n')) {
    const key = /^([A-Za-z_][\w-]*)\s*:/.exec(line)?.[1];
    if (key !== undefined) {
      inUnknownKey = !claimed.has(key);
      blanks = [];
    } else if (BLOCK_LIST_BOUNDARY.test(line)) {
      // A line at the first column that names no known key is a raw line of its own.
      inUnknownKey = true;
      blanks = [];
    }
    if (!inUnknownKey) continue;
    if (line.trim() === '') {
      blanks.push(line);
    } else {
      lines.push(...blanks, line);
      blanks = [];
    }
  }
  return lines;
}

/** Keys whose list may be written as "- item" lines under the key, not only as one flow line. */
const BLOCK_LIST_KEYS = new Set([
  'tags', 'sources', 'links', 'aliases', 'supersedes', 'merged_from', 'conflict_with', 'about',
]);

/** A line that ends a block list: text at the first column that is neither a dash item nor a comment. */
const BLOCK_LIST_BOUNDARY = /^[^\s#-]/;

/**
 * The empty list a field gets in memory when its raw lines are not a list this version reads: an unreadable block list,
 * or a scalar `about`. Its raw lines stay in `extra`, and a write keeps them only while the field still holds this same
 * list: a caller that sets or clears the field replaces it.
 */
const unreadableLists = new WeakSet<string[]>();

function unreadableList(): string[] {
  const list: string[] = [];
  unreadableLists.add(list);
  return list;
}

/** True for the empty stand-in of a list this version cannot read: its raw lines stay in `extra` until the field is set or cleared. */
export function standsIn(list: string[] | undefined): boolean {
  return list !== undefined && list.length === 0 && unreadableLists.has(list);
}

/**
 * Lists written under their key. A key with an empty value is read with the lines below it, up to the next line that
 * ends the block (BLOCK_LIST_BOUNDARY). When a key occurs twice, the last occurrence decides, as in parseSimpleYaml.
 * A null entry is a block the yaml package cannot read as a list of strings; its raw lines are kept.
 */
function readBlockLists(yamlBlock: string): Map<string, string[] | null> {
  const lines = yamlBlock.split('\n');
  const lists = new Map<string, string[] | null>();
  for (let start = 0; start < lines.length; start++) {
    const key = /^([A-Za-z_][\w-]*)\s*:/.exec(lines[start])?.[1];
    if (key === undefined || !BLOCK_LIST_KEYS.has(key)) continue;
    const value = lines[start].slice(lines[start].indexOf(':') + 1).trim();
    // A comment after the key (`tags: # note`) is not a value: the key is read as empty, and the list below it counts.
    if (value !== '' && !value.startsWith('#')) {
      lists.delete(key);
      continue;
    }
    lists.set(key, readBlockListItems(lines, start, key));
  }
  return lists;
}

/**
 * Items of the list under `key`, read by the yaml package from the key line and the lines below it up to the line that ends
 * the block. Comments and quoted ` #` are YAML's own. Returns null when the block is not a list of strings, when it does not
 * parse, or when the yaml package cannot be loaded; an empty key is an empty list.
 * The failsafe schema keeps every scalar as written, so `007`, `1.10` and `true` stay as text.
 * The yaml package is loaded here, not at import time: a plugin copy without node_modules must still load this module.
 */
function readBlockListItems(lines: string[], start: number, key: string): string[] | null {
  let end = start + 1;
  while (end < lines.length && !BLOCK_LIST_BOUNDARY.test(lines[end])) end++;
  let doc: unknown;
  try {
    const yaml = createRequire(import.meta.url)('yaml') as typeof Yaml;
    doc = yaml.parse(lines.slice(start, end).join('\n'), { schema: 'failsafe' });
  } catch {
    return null;
  }
  const value = typeof doc === 'object' && doc !== null ? (doc as Record<string, unknown>)[key] : undefined;
  // Under the failsafe schema an empty value is the empty string, not null: `aliases:` alone is an empty list.
  if (value === undefined || value === null || value === '') return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) return null;
  return (value as string[]).filter(Boolean);
}

/** Simple YAML parser for frontmatter (key: value pairs, no nesting). */
function parseSimpleYaml(yaml: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of yaml.split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();
    // Strip surrounding quotes and unescape
    if (value.startsWith('"') && value.endsWith('"')) {
      value = unescapeYamlString(unquoteYamlScalar(value));
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = unquoteYamlScalar(value);
    }
    if (key) result[key] = value;
  }
  return result;
}

/** Parse YAML array: [item1, item2] or bare string → string[]. */
function parseYamlArray(value: string | undefined): string[] {
  if (!value) return [];
  const trimmed = value.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return splitFlowSequenceItems(trimmed.slice(1, -1))
      .map((item) => {
        const scalar = item.trim();
        const unquoted = unquoteYamlScalar(scalar);
        return scalar.startsWith('"') && scalar.endsWith('"')
          ? unescapeYamlString(unquoted)
          : unquoted;
      })
      .filter(Boolean);
  }
  return trimmed ? [trimmed] : [];
}

/**
 * Serialize frontmatter + content to markdown string.
 */
export function serializePage(page: WikiPage): string {
  const fm = page.frontmatter;
  const lists: Array<[string, string[] | undefined]> = [
    ['tags', fm.tags], ['sources', fm.sources], ['links', fm.links], ['aliases', fm.aliases], ['supersedes', fm.supersedes],
    ['merged_from', fm.merged_from], ['conflict_with', fm.conflict_with], ['about', fm.about],
  ];
  // A list this version could not read, or a scalar `about`, is written as its raw lines, not as its empty default.
  const standIns = new Set(lists.filter(([, list]) => standsIn(list)).map(([key]) => key));
  const known = [
    `title: "${escapeYamlString(fm.title)}"`,
    `tags: [${fm.tags.map(t => `"${escapeYamlString(t)}"`).join(', ')}]`,
    `created: ${fm.created}`,
    `updated: ${fm.updated}`,
    `sources: [${fm.sources.map(s => `"${escapeYamlString(s)}"`).join(', ')}]`,
    `links: [${fm.links.map(l => `"${escapeYamlString(l)}"`).join(', ')}]`,
    `category: ${fm.category}`,
    `confidence: ${fm.confidence}`,
    `schemaVersion: ${fm.schemaVersion}`,
    ...(fm.revision !== undefined ? [`revision: ${fm.revision}`] : []),
    ...(fm.lifecycle !== undefined ? [`lifecycle: ${fm.lifecycle}`] : []),
    ...(fm.superseded_by ? [`superseded_by: "${escapeYamlString(fm.superseded_by)}"`] : []),
    ...(fm.supersedes?.length ? [`supersedes: [${fm.supersedes.map(s => `"${escapeYamlString(s)}"`).join(', ')}]`] : []),
    ...(fm.valid_from ? [`valid_from: "${escapeYamlString(fm.valid_from)}"`] : []),
    ...(fm.valid_until ? [`valid_until: "${escapeYamlString(fm.valid_until)}"`] : []),
    ...(fm.lifecycle_at ? [`lifecycle_at: "${escapeYamlString(fm.lifecycle_at)}"`] : []),
    ...(fm.lifecycle_reason ? [`lifecycle_reason: "${escapeYamlString(fm.lifecycle_reason)}"`] : []),
    ...(fm.conflicted ? ['conflicted: true'] : []),
    ...(fm.conflict_with?.length ? [`conflict_with: [${fm.conflict_with.map(c => `"${escapeYamlString(c)}"`).join(', ')}]`] : []),
    ...(fm.recall ? ['recall: true'] : []),
    ...(fm.recall_summary ? [`recall_summary: "${escapeYamlString(fm.recall_summary)}"`] : []),
    ...(fm.origin ? [`origin: ${fm.origin}`] : []),
    ...(fm.evidence ? [`evidence: "${escapeYamlString(fm.evidence)}"`] : []),
    ...(fm.about?.length ? [`about: [${fm.about.map(a => `"${escapeYamlString(a)}"`).join(', ')}]`] : []),
    ...(fm.aliases?.length ? [`aliases: [${fm.aliases.map(a => `"${escapeYamlString(a)}"`).join(', ')}]`] : []),
    ...(fm.relations?.length ? [`relations: ${JSON.stringify(fm.relations)}`] : []),
    ...(fm.merged_from?.length ? [`merged_from: [${fm.merged_from.map(m => `"${escapeYamlString(m)}"`).join(', ')}]`] : []),
    ...(fm.imported_from ? [`imported_from: ${JSON.stringify(fm.imported_from)}`] : []),
  ].filter(line => !standIns.has(line.split(':')[0]));
  // A raw line of a key written above from the frontmatter is dropped, so no key is written twice. A list the write sets or
  // clears, other than a stand-in, drops its raw lines too, so a cleared field does not come back.
  const written = new Set([...known.map(line => line.split(':')[0]), ...lists.map(([key]) => key).filter(key => !standIns.has(key))]);
  let dropping = false;
  const kept = (fm.extra ?? []).filter(line => {
    const key = /^([A-Za-z_][\w-]*)\s*:/.exec(line)?.[1];
    if (key !== undefined) dropping = written.has(key);
    else if (BLOCK_LIST_BOUNDARY.test(line)) dropping = false;
    return !dropping;
  });
  const yaml = [...known, ...kept].join('\n');

  return `---\n${yaml}\n---\n${page.content}`;
}

// ============================================================================
// Path Security
// ============================================================================

/**
 * Validate that a filename is safe (no path traversal).
 * Rejects filenames containing path separators or '..' sequences.
 * Returns the resolved path if safe, null otherwise.
 */
function safeWikiPath(wikiDir: string, filename: string): string | null {
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
    return null;
  }
  const filePath = join(wikiDir, filename);
  const resolved = resolve(filePath);
  if (!resolved.startsWith(resolve(wikiDir) + sep)) {
    return null;
  }
  return filePath;
}

// ============================================================================
// Read Operations (no lock needed)
// ============================================================================

/** Read a single wiki page by filename. Returns null if not found or unparseable. */
export function readPage(root: WikiRoot, filename: string): WikiPage | null {
  return readPageInDir(getWikiDir(root), filename);
}

function readPageInDir(wikiDir: string, filename: string): WikiPage | null {
  if (isSchemaFile(wikiDir, filename)) return null;
  const filePath = safeWikiPath(wikiDir, filename);
  if (!filePath) return null;

  if (!existsSync(filePath)) return null;

  try {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed = parseFrontmatter(raw);
    if (!parsed) return null;

    return {
      filename,
      frontmatter: parsed.frontmatter,
      content: parsed.content,
    };
  } catch {
    return null;
  }
}

/** True when a page file exists, even if its frontmatter does not parse (readPage returns null for that). */
export function pageFileExists(root: WikiRoot, filename: string): boolean {
  const wikiDir = getWikiDir(root);
  if (isSchemaFile(wikiDir, filename)) return false;
  const filePath = safeWikiPath(wikiDir, filename);
  return filePath !== null && existsSync(filePath);
}

/** List all wiki page filenames (excluding index.md and log.md). */
export function listPages(root: WikiRoot): string[] {
  const wikiDir = getWikiDir(root);
  if (!existsSync(wikiDir)) return [];

  return readdirSync(wikiDir)
    .filter(f => isPageFilename(f) && !isSchemaFile(wikiDir, f))
    .sort();
}

/** Read a page from its file, for a page outside the project wiki (the global library). Null when it cannot be read. */
export function readPageFile(filePath: string, filename: string): WikiPage | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = parseFrontmatter(readFileSync(filePath, 'utf-8'));
    if (!parsed) return null;
    return { filename, frontmatter: parsed.frontmatter, content: parsed.content };
  } catch {
    return null;
  }
}

/** Read all wiki pages. */
export function readAllPages(root: WikiRoot): WikiPage[] {
  return listPages(root)
    .map(f => readPage(root, f))
    .filter((p): p is WikiPage => p !== null);
}

/** Read index.md content. Returns null if not found. */
export function readIndex(root: WikiRoot): string | null {
  const indexPath = join(getWikiDir(root), INDEX_FILE);
  if (!existsSync(indexPath)) return null;
  return readFileSync(indexPath, 'utf-8');
}

/** Read log.md content. Returns null if not found. */
export function readLog(root: WikiRoot): string | null {
  const logPath = join(getWikiDir(root), LOG_FILE);
  if (!existsSync(logPath)) return null;
  return readFileSync(logPath, 'utf-8');
}

// ============================================================================
// Write Operations (MUST be called inside withWikiLock)
// ============================================================================

/** Who writes a page, recorded in the history row of the version that write replaces. */
export interface WikiWriteMeta {
  op: string;
  requestId?: string;
  /** Event time of the write: the version it replaces is superseded at this time. Left out, the time of the write. */
  at?: string;
}

/**
 * Write a wiki page to disk. MUST be called inside withWikiLock.
 * With OMC_WIKI_HISTORY=1 the replaced version is kept and the page gets its next revision.
 */
export function writePageUnsafe(root: WikiRoot, page: WikiPage, meta: WikiWriteMeta = { op: 'write' }): void {
  const wikiDir = getWikiDir(root);
  if (RESERVED_FILES.has(page.filename) || isSchemaFile(wikiDir, page.filename)) {
    throw new Error(`Cannot write to reserved wiki file: ${page.filename}`);
  }
  ensureWikiDir(root);
  const filePath = safeWikiPath(wikiDir, page.filename);
  if (!filePath) throw new Error(`Invalid wiki page filename: ${page.filename}`);
  if (historyEnabled()) recordRevisionUnsafe(wikiDir, page, filePath, meta);
  atomicWriteFileSync(filePath, serializePage(page));
  // The publish queue takes the pages of a project; the global library is not published.
  if (typeof root === 'string') enqueuePublish(root, [{
    project: root,
    key: page.filename,
    kind: 'wiki',
    title: page.frontmatter.title,
    body: page.content,
    tags: page.frontmatter.tags,
    sources: page.frontmatter.sources,
    created: page.frontmatter.created,
  }]);
}

/** Keep the bytes of the version being replaced and set the revision of the new one. */
function recordRevisionUnsafe(wikiDir: string, page: WikiPage, filePath: string, meta: WikiWriteMeta): void {
  // A name reused after its page was archived continues the numbering of the stored versions.
  const rows = readHistoryRows(wikiDir, page.filename);
  if (!existsSync(filePath)) {
    page.frontmatter.revision = revisionAfterRows(rows);
    return;
  }
  const now = new Date().toISOString();
  const bytes = readFileSync(filePath);
  const previous = parseFrontmatter(bytes.toString('utf-8'));
  // A file written while history was off has no revision; it continues after the stored versions.
  const revision = previous?.frontmatter.revision ?? revisionAfterRows(rows);
  // The replaced version was recorded when the write before it replaced its predecessor,
  // or when the page was last created or updated if no version was replaced yet.
  const recordedAt = recordedSince(rows, previous?.frontmatter.created ?? now, previous?.frontmatter.updated);
  appendSnapshotUnsafe(wikiDir, page.filename, {
    revision,
    recordedAt,
    supersededAt: meta.at ?? now,
    op: meta.op,
    requestId: meta.requestId,
    bytes,
  });
  page.frontmatter.revision = revision + 1;
}

/** Delete a wiki page and its history. MUST be called inside withWikiLock. */
export function deletePageUnsafe(root: WikiRoot, filename: string): boolean {
  // Case-insensitive: on Windows and macOS "LOG.md" opens log.md.
  if (RESERVED_FILES.has(filename.toLowerCase()) || !filename.endsWith('.md')) return false;
  const wikiDir = getWikiDir(root);
  if (isSchemaFile(wikiDir, filename)) return false;
  const filePath = safeWikiPath(wikiDir, filename);
  if (!filePath) return false;
  if (!existsSync(filePath)) return false;
  unlinkSync(filePath);
  removeCurrentHistoryUnsafe(wikiDir, filename);
  return true;
}

/**
 * Regenerate index.md from all pages. MUST be called inside withWikiLock.
 *
 * Format:
 * # Wiki Index
 * ## Category
 * - [Title](filename) — first line of content
 */
export function updateIndexUnsafe(root: WikiRoot): void {
  const wikiDir = ensureWikiDir(root);
  const active = readAllPages(root).filter(isActivePage);
  atomicWriteFileSync(join(wikiDir, INDEX_FILE), renderIndex(active, new Date().toISOString()));
}

/** True for a page that is served by default: not superseded and not withdrawn, whatever the history switch says. */
export function isActivePage(page: WikiPage): boolean {
  return hasActiveLifecycle(page);
}

/**
 * True for a page whose lifecycle value this version does not know: the value is kept as a raw `lifecycle:` line. A page with
 * no lifecycle line at all is not one of them.
 */
export function hasUnknownLifecycle(page: WikiPage): boolean {
  return page.frontmatter.lifecycle === undefined && rawLinesOf(page.frontmatter.extra ?? [], 'lifecycle').length > 0;
}

/** False for a superseded or withdrawn page and for a page whose lifecycle value is unknown, whatever the history switch says. */
export function hasActiveLifecycle(page: WikiPage): boolean {
  if (page.frontmatter.lifecycle !== undefined) return page.frontmatter.lifecycle === 'active';
  return !hasUnknownLifecycle(page);
}

/** The index.md text for these pages, grouped by category. */
export function renderIndex(pages: WikiPage[], generatedAt: string): string {
  const byCategory = new Map<string, WikiPage[]>();

  for (const page of pages) {
    const cat = page.frontmatter.category;
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat)!.push(page);
  }

  const lines: string[] = [
    '# Wiki Index',
    '',
    `> ${pages.length} pages | Last updated: ${generatedAt}`,
    '',
  ];

  const sortedCategories = [...byCategory.keys()].sort();
  for (const cat of sortedCategories) {
    lines.push(`## ${cat}`);
    lines.push('');
    for (const page of byCategory.get(cat)!) {
      const summary = page.content.split('\n').find(l => l.trim().length > 0)?.trim() || '';
      const truncated = summary.length > 80 ? summary.slice(0, 77) + '...' : summary;
      const note = hasUnknownLifecycle(page) ? ' (lifecycle this version does not know)' : '';
      lines.push(`- [${page.frontmatter.title}](${page.filename}) — ${truncated}${note}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/** Append a log entry to log.md. MUST be called inside withWikiLock. */
export function appendLogUnsafe(root: WikiRoot, entry: WikiLogEntry): void {
  const wikiDir = ensureWikiDir(root);
  const logPath = join(wikiDir, LOG_FILE);

  const logLine = `## [${entry.timestamp}] ${entry.operation}\n` +
    `- **Pages:** ${entry.pagesAffected.join(', ') || 'none'}\n` +
    `- **Summary:** ${entry.summary}\n\n`;

  let existing = '';
  if (existsSync(logPath)) {
    existing = readFileSync(logPath, 'utf-8');
  } else {
    existing = '# Wiki Log\n\n';
  }

  atomicWriteFileSync(logPath, existing + logLine);
}

/**
 * Write the reserved environment.md page. MUST be called inside withWikiLock.
 *
 * environment.md is a reserved file (excluded from index/listPages and
 * rejected by writePageUnsafe), so project-memory feeding gets a dedicated
 * write path — mirroring updateIndexUnsafe and appendLogUnsafe.
 */
export function writeEnvironmentUnsafe(root: WikiRoot, page: WikiPage): void {
  const wikiDir = ensureWikiDir(root);
  atomicWriteFileSync(join(wikiDir, ENVIRONMENT_FILE), serializePage(page));
}

// ============================================================================
// Safe Write Operations (acquire lock internally)
// ============================================================================

/** Write a page with automatic locking and index/log update. */
export function writePage(root: WikiRoot, page: WikiPage, meta?: WikiWriteMeta): void {
  withWikiLock(root, () => {
    writePageUnsafe(root, page, meta);
    updateIndexUnsafe(root);
  });
}

/** Delete a page with automatic locking and index update. */
export function deletePage(root: WikiRoot, filename: string): boolean {
  return withWikiLock(root, () => {
    const result = deletePageUnsafe(root, filename);
    if (result) {
      updateIndexUnsafe(root);
    }
    return result;
  });
}

/** Append a log entry with automatic locking. */
export function appendLog(root: WikiRoot, entry: WikiLogEntry): void {
  withWikiLock(root, () => {
    appendLogUnsafe(root, entry);
  });
}

// ============================================================================
// Slug Utilities
// ============================================================================

const MAX_SLUG_LENGTH = 64;
// 64 bits: for 10,000 pages with the same prefix, the chance of any collision is below 1 in 10^11.
const TITLE_HASH_LENGTH = 16;

/** The ASCII letters and digits of a title, joined with hyphens. Empty when there are none. */
function asciiSlugBase(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function hashTitle(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, TITLE_HASH_LENGTH);
}

/** The hash in the old page-<hash>.md names. Similar titles can collide, so use it only to find old pages. */
function legacyHashTitle(text: string): string {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(16).padStart(8, '0');
}

/**
 * Convert a title to a filename slug.
 *
 * To find the page of a title, use resolvePageFilename: pages saved by older
 * versions can have another name.
 */
export function titleToSlug(title: string): string {
  const base = asciiSlugBase(title);

  if (!base) {
    // Non-ASCII-only titles (CJK, Cyrillic, etc.) produce an empty base.
    // Generate a deterministic hash-based fallback to avoid all such titles
    // colliding on the same ".md" hidden dotfile.
    return `page-${hashTitle(title)}.md`;
  }

  // All words of the title. Case and punctuation do not count, the same as for
  // ASCII titles. The order matters: punctuation after a word can change how its
  // last letter is lowercased ("Σ"), and lowercasing can decompose a letter ("ΐ").
  // Marks go with the character before them, such as the variation selector in "⚠️".
  const words = title
    .replace(/(?:[^\p{L}\p{M}\p{N}]\p{M}*)+/gu, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .normalize('NFC');
  const mixed = /(?![a-z0-9])[\p{L}\p{N}]/u.test(words);
  if (!mixed && base.length <= MAX_SLUG_LENGTH && !RESERVED_FILES.has(`${base}.md`)) {
    // "schema.md" is the graph schema's name on a case-insensitive file system, so the title "Schema" gets a hashed name.
    return base === 'schema' ? `schema-${hashTitle(base)}.md` : `${base}.md`;
  }

  // Include the words lost to ASCII conversion or truncation in the hash.
  const key = mixed ? words : base;
  const prefix = asciiSlugBase(key).slice(0, MAX_SLUG_LENGTH - TITLE_HASH_LENGTH - 1).replace(/-$/, '');
  return `${prefix || 'page'}-${hashTitle(key)}.md`;
}

type PageLookup = (filename: string) => WikiPage | null | undefined;

/**
 * The names older versions gave a page, latest first: the ASCII part of the title,
 * or a weaker hash when there is none. v4.11.0 used ".md" instead of that hash.
 */
function legacyFilenames(title: string): string[] {
  const base = asciiSlugBase(title).slice(0, MAX_SLUG_LENGTH);
  return base ? [`${base}.md`] : [`page-${legacyHashTitle(title)}.md`, '.md'];
}

function findPageFilename(title: string, getPage: PageLookup): string {
  const slug = titleToSlug(title);
  const [legacy] = legacyFilenames(title);
  if (legacy === slug || RESERVED_FILES.has(legacy)) return slug;

  const page = getPage(legacy);
  return page && titleToSlug(page.frontmatter.title) === slug ? legacy : slug;
}

/**
 * Get the filename of the page with this title, whether or not it exists yet.
 *
 * Long ASCII titles used to be cut to 64 characters without a hash.
 * Titles that mix ASCII and other letters used to be saved under the ASCII part
 * alone ("jwt.md"), and titles without ASCII letters or digits under a shorter
 * hash ("page-569e44af.md"). Such a page keeps its name as long as it has this title.
 */
export function resolvePageFilename(root: WikiRoot, title: string): string {
  return resolvePageFilenameInDir(getWikiDir(root), title);
}

/** The same as resolvePageFilename, for the wiki directory itself (the folder that holds index.md). */
export function resolvePageFilenameInDir(wikiDir: string, title: string): string {
  return findPageFilename(title, filename => readPageInDir(wikiDir, filename));
}

/**
 * Get the filename of a page named either by its title or by its filename ("billing.md"). A name ending in .md is a
 * filename when that page exists; otherwise it is a title. A historical read also takes the filename of a page that is
 * archived by a merge but has stored versions.
 */
export function resolvePageReference(root: WikiRoot, name: string, historical = false): string {
  if (name.endsWith('.md') && (readPage(root, name) || (historical && hasStoredVersions(root, name)))) return name;
  return resolvePageFilename(root, name);
}

function hasStoredVersions(root: WikiRoot, filename: string): boolean {
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) return false;
  return readHistoryRows(getWikiDir(root), filename).length > 0;
}

/** Get the names in the [[wiki-link]] references of a text. */
export function extractWikiLinkNames(content: string): string[] {
  const matches = content.match(/\[\[([^\]]+)\]\]/g) ?? [];
  return [...new Set(matches.map(m => m.slice(2, -2).trim()))];
}

/**
 * Get the links of a page, with legacy names replaced by the current ones.
 *
 * Links are stored as filenames, so "[[JWT 만료 정책]]" can be stored as "jwt.md"
 * while its page is now "jwt-e139ecc177c37cb5.md". The titles are still in the content.
 * A stored link is dropped only when it has no page and every title behind it
 * has one under another name.
 */
export function resolveStoredLinks(page: WikiPage, getPage: PageLookup): string[] {
  const namesByLegacy = new Map<string, string[]>();
  for (const name of extractWikiLinkNames(page.content)) {
    for (const legacy of legacyFilenames(name)) {
      const names = namesByLegacy.get(legacy);
      if (names) names.push(name);
      else namesByLegacy.set(legacy, [name]);
    }
  }

  return [...new Set(page.frontmatter.links.flatMap(link => {
    const names = namesByLegacy.get(link) ?? [];
    const moved = names
      .map(name => findPageFilename(name, getPage))
      .filter(filename => filename !== link && getPage(filename));
    const isReplaced = names.length > 0 && moved.length === names.length && !getPage(link);
    return isReplaced ? moved : [link, ...moved];
  }))];
}
