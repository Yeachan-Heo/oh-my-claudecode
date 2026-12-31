/**
 * Memory entries as JSON Lines: one entry per line, each line carrying the format version in `v`.
 *
 * A line with `v` is a native entry and is checked strictly: an unknown version, field or value refuses the line.
 * A line without `v` is a simple export from another program: `content` with an optional `date`, `tags` and `id`.
 * A line that cannot be read is reported with its line number and skipped; the other lines still load.
 *
 * An import is planned in memory and writes nothing. Every imported entry is stored with origin `imported`,
 * keeps its dates, and never carries a recall approval, so it is not offered to prompts until the owner approves it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync, ensureDirSync } from '../../lib/atomic-write.js';
import type { WikiCategory, WikiLifecycle } from '../../hooks/wiki/types.js';

export const MEMORY_JSONL_VERSION = 1;
/** A line longer than this is refused before it is parsed. */
export const MAX_JSONL_LINE_BYTES = 256 * 1024;

export type MemoryOrigin = 'owner' | 'agent' | 'imported' | 'team';
export type MemoryConfidence = 'high' | 'medium' | 'low';

/** One memory entry. Dates are YYYY-MM-DD; `created` is absent for a foreign line without a date. */
export interface MemoryEntry {
  id: string;
  origin: MemoryOrigin;
  title: string;
  body: string;
  category?: WikiCategory;
  created?: string;
  updated?: string;
  /** The date from which the content holds. */
  valid_from?: string;
  valid_until?: string;
  tags?: string[];
  aliases?: string[];
  sources?: string[];
  lifecycle?: WikiLifecycle;
  superseded_by?: string;
  supersedes?: string[];
  confidence?: MemoryConfidence;
  /** Owner approval for prompts. An import never sets it. */
  recall?: boolean;
  recall_summary?: string;
  evidence?: string;
  about?: string[];
}

type FieldKind = 'id' | 'ids' | 'origin' | 'text' | 'texts' | 'category' | 'date' | 'lifecycle' | 'confidence' | 'boolean';

/** Every field of an entry with its kind. The key order is the order of each written line. */
const FIELD_KIND = {
  id: 'id',
  origin: 'origin',
  title: 'text',
  body: 'text',
  category: 'category',
  created: 'date',
  updated: 'date',
  valid_from: 'date',
  valid_until: 'date',
  tags: 'texts',
  aliases: 'texts',
  sources: 'texts',
  lifecycle: 'lifecycle',
  superseded_by: 'id',
  supersedes: 'ids',
  confidence: 'confidence',
  recall: 'boolean',
  recall_summary: 'text',
  evidence: 'text',
  about: 'texts',
} satisfies Record<keyof MemoryEntry, FieldKind>;

const REQUIRED_FIELDS = ['id', 'origin', 'title', 'body'] as const;
/** Fields an import does not compare: where an entry came from and whether its owner approved it for prompts. */
const LOCAL_FIELDS = new Set<string>(['origin', 'recall', 'recall_summary']);

const ORIGIN_SET = { owner: true, agent: true, imported: true, team: true } satisfies Record<MemoryOrigin, true>;
const CATEGORY_SET = {
  architecture: true,
  decision: true,
  pattern: true,
  debugging: true,
  environment: true,
  'session-log': true,
  reference: true,
  convention: true,
} satisfies Record<WikiCategory, true>;
const LIFECYCLE_SET = { active: true, superseded: true, withdrawn: true } satisfies Record<WikiLifecycle, true>;
const CONFIDENCE_SET = { high: true, medium: true, low: true } satisfies Record<MemoryConfidence, true>;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FOREIGN_TITLE_CHARS = 80;

type Result<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface MemoryJsonlBadLine {
  /** Line number, counted from 1. */
  line: number;
  reason: string;
}

export interface MemoryJsonlRead {
  entries: MemoryEntry[];
  bad: MemoryJsonlBadLine[];
}

export interface MemoryImportConflict {
  id: string;
  /** The fields whose values differ from the stored entry. */
  fields: string[];
}

export interface MemoryImportPlan {
  /** Entries to store, each with origin `imported` and no recall approval. */
  added: MemoryEntry[];
  /** Ids already stored with the same content. */
  same: string[];
  /** Ids already stored with other content. They are not written. */
  conflicts: MemoryImportConflict[];
}

function fail(reason: string): Result<never> {
  return { ok: false, reason };
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isTexts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function isKey(set: object, value: unknown): value is string {
  return typeof value === 'string' && Object.hasOwn(set, value);
}

/** The reason a value does not fit its field, or null when it does. */
function checkValue(kind: FieldKind, value: unknown): string | null {
  switch (kind) {
    case 'id':
      return isId(value) ? null : 'must be an id of letters, digits, dots, underscores or dashes';
    case 'ids':
      return Array.isArray(value) && value.every(isId) ? null : 'must be a list of ids';
    case 'origin':
      return isKey(ORIGIN_SET, value) ? null : `must be one of ${Object.keys(ORIGIN_SET).join(', ')}`;
    case 'text':
      return isText(value) ? null : 'must be a non-empty text';
    case 'texts':
      return isTexts(value) ? null : 'must be a list of non-empty texts';
    case 'category':
      return isKey(CATEGORY_SET, value) ? null : 'is not a known category';
    case 'date':
      return isDate(value) ? null : 'must be a date as YYYY-MM-DD';
    case 'lifecycle':
      return isKey(LIFECYCLE_SET, value) ? null : `must be one of ${Object.keys(LIFECYCLE_SET).join(', ')}`;
    case 'confidence':
      return isKey(CONFIDENCE_SET, value) ? null : `must be one of ${Object.keys(CONFIDENCE_SET).join(', ')}`;
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true or false';
  }
}

/** A native line: every field must be known and valid, and the required fields present. */
function parseNative(raw: Record<string, unknown>): Result<MemoryEntry> {
  if (raw.v !== MEMORY_JSONL_VERSION) return fail(`unknown format version ${JSON.stringify(raw.v)}`);
  const entry: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (key === 'v') continue;
    if (!Object.hasOwn(FIELD_KIND, key)) return fail(`unknown field ${key}`);
    const reason = checkValue(FIELD_KIND[key as keyof MemoryEntry], raw[key]);
    if (reason !== null) return fail(`${key} ${reason}`);
    entry[key] = raw[key];
  }
  for (const key of REQUIRED_FIELDS) {
    if (!Object.hasOwn(entry, key)) return fail(`missing ${key}`);
  }
  return { ok: true, value: entry as unknown as MemoryEntry };
}

/** The first non-blank line of a text, cut to a fixed number of characters. */
function titleOf(text: string): string {
  const line = text.split('\n').map((part) => part.trim()).find((part) => part !== '') ?? '';
  return Array.from(line).slice(0, FOREIGN_TITLE_CHARS).join('');
}

/** A simple export line: `content` with an optional `date`, `tags` and `id`. Other fields are ignored. */
function parseForeign(raw: Record<string, unknown>): Result<MemoryEntry> {
  const { content, date, tags, id } = raw;
  if (!isText(content)) return fail('content must be a non-empty text');
  if (date !== undefined && !isDate(date)) return fail('date must be a date as YYYY-MM-DD');
  if (tags !== undefined && !isTexts(tags)) return fail('tags must be a list of non-empty texts');
  if (id !== undefined && !isId(id)) return fail('id must be an id of letters, digits, dots, underscores or dashes');

  const created = isDate(date) ? date : undefined;
  const digest = createHash('sha256')
    .update(JSON.stringify([content, created ?? null, isTexts(tags) ? tags : []]))
    .digest('hex')
    .slice(0, 16);
  const entry: MemoryEntry = {
    id: isId(id) ? id : `ext-${digest}`,
    origin: 'imported',
    title: titleOf(content),
    body: content,
  };
  if (created !== undefined) entry.created = created;
  if (isTexts(tags)) entry.tags = tags;
  return { ok: true, value: entry };
}

function parseLine(line: string): Result<MemoryEntry> {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return fail('not valid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail('not a JSON object');
  const raw = value as Record<string, unknown>;
  return Object.hasOwn(raw, 'v') ? parseNative(raw) : parseForeign(raw);
}

/** Reads JSON Lines text. A line that cannot be read is reported, and the other lines still load. CRLF line ends are accepted. */
export function parseMemoryJsonl(text: string): MemoryJsonlRead {
  const out: MemoryJsonlRead = { entries: [], bad: [] };
  text.split('\n').forEach((raw, index) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') return;
    const number = index + 1;
    if (Buffer.byteLength(line, 'utf8') > MAX_JSONL_LINE_BYTES) {
      out.bad.push({ line: number, reason: `longer than ${MAX_JSONL_LINE_BYTES} bytes` });
      return;
    }
    const result = parseLine(line);
    if (result.ok) out.entries.push(result.value);
    else out.bad.push({ line: number, reason: result.reason });
  });
  return out;
}

/** Reads a JSON Lines file. A missing file has no entries. */
export function readMemoryJsonl(file: string): MemoryJsonlRead {
  if (!existsSync(file)) return { entries: [], bad: [] };
  return parseMemoryJsonl(readFileSync(file, 'utf8'));
}

/** The line of an entry: the version first, then the fields that are set, in the order of FIELD_KIND. */
function lineOf(entry: MemoryEntry): Record<string, unknown> {
  const line: Record<string, unknown> = { v: MEMORY_JSONL_VERSION };
  for (const key of Object.keys(FIELD_KIND)) {
    const value = entry[key as keyof MemoryEntry];
    if (value !== undefined) line[key] = value;
  }
  return line;
}

/** The text of a JSON Lines file. Throws when an entry would not read back. */
export function formatMemoryJsonl(entries: MemoryEntry[]): string {
  return entries
    .map((entry) => {
      const line = lineOf(entry);
      const check = parseNative(line);
      if (!check.ok) throw new Error(`entry ${entry.id} cannot be written: ${check.reason}`);
      return `${JSON.stringify(line)}\n`;
    })
    .join('');
}

/** Writes the entries to a file in one atomic replace. The file is private to the user. */
export function writeMemoryJsonl(file: string, entries: MemoryEntry[]): void {
  const text = formatMemoryJsonl(entries);
  ensureDirSync(dirname(file));
  atomicWriteFileSync(file, text);
}

/** The entry as it would be stored by an import: origin `imported`, and no recall approval. */
function asImported(entry: MemoryEntry): MemoryEntry {
  const stored: MemoryEntry = { ...entry, origin: 'imported' };
  delete stored.recall;
  delete stored.recall_summary;
  return stored;
}

function differingFields(stored: MemoryEntry, incoming: MemoryEntry): string[] {
  return Object.keys(FIELD_KIND).filter((key) => {
    if (LOCAL_FIELDS.has(key)) return false;
    const field = key as keyof MemoryEntry;
    return JSON.stringify(stored[field]) !== JSON.stringify(incoming[field]);
  });
}

/**
 * Plans an import of `incoming` into `existing` without writing anything. An incoming entry is new when its id is not
 * stored, the same when the stored entry has equal content, and a conflict when the content differs. Origin and recall
 * approval are not compared. Running the plan again on the result of `added` gives no new entries.
 */
export function planMemoryImport(incoming: MemoryEntry[], existing: MemoryEntry[]): MemoryImportPlan {
  const known = new Map<string, MemoryEntry>(existing.map((entry): [string, MemoryEntry] => [entry.id, entry]));
  const plan: MemoryImportPlan = { added: [], same: [], conflicts: [] };
  for (const entry of incoming) {
    const stored = asImported(entry);
    const current = known.get(stored.id);
    if (current === undefined) {
      known.set(stored.id, stored);
      plan.added.push(stored);
      continue;
    }
    const fields = differingFields(current, stored);
    if (fields.length === 0) plan.same.push(stored.id);
    else plan.conflicts.push({ id: stored.id, fields });
  }
  return plan;
}
