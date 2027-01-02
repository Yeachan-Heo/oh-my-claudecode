/**
 * Wiki Relations
 *
 * Graph-mode schema: the `## Relations` section of `.omc/wiki/SCHEMA.md`.
 * The table there is the only vocabulary of typed relations for ingest in graph mode.
 * Graph mode is on only when OMC_WIKI_GRAPH=1 and that section exists.
 *
 * Explicit links (memory_entry link, unlink) work without graph mode. A link may name any relation; the table's tags
 * apply only to a name the table has.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { getWikiDir, readPage, resolvePageReference, SCHEMA_FILE, withWikiLock, writePageUnsafe, type WikiRoot } from './storage.js';
import type { WikiPage, WikiRejectedRelation, WikiRelation, WikiRelationInput } from './types.js';

export interface WikiRelationType {
  /** Relation name, uppercase, e.g. CONTRIBUTED_TO */
  rel: string;
  /** Tag the subject page must carry */
  from: string;
  /** Tag the target page must carry */
  to: string;
  notes: string;
}

export interface WikiRelationSchema {
  relations: WikiRelationType[];
}

/** Relation names are uppercase words. RELATED_TO is too vague to be a relation name. */
const RELATION_NAME = /^[A-Z][A-Z0-9_]*$/;
const REJECTED_RELATION_NAMES = new Set(['RELATED_TO']);

/**
 * The relation name a text stands for: the text trimmed and uppercased, or null when it is not a name the link rules accept.
 * Every relation name of the wiki goes through this check: the schema table, the explicit links and the reverie import.
 */
export function relationNameOf(text: string): string | null {
  const rel = text.trim().toUpperCase();
  return RELATION_NAME.test(rel) && !REJECTED_RELATION_NAMES.has(rel) ? rel : null;
}

/** A domain or range of a relation type that any page may take. */
export const ANY_TAG = '*';

/** Source recorded on a relation that an entry gets from the memory_entry link action. */
export const LINK_SOURCE = 'memory_entry';

/** Source recorded on a relation the reverie import writes: a link of the database, which has no quote. */
export const REVERIE_SOURCE = 'reverie';

/** The relations of a wiki with no SCHEMA.md Relations table of its own; its tags are any, as an explicit link needs. */
const BUILT_IN_RELATIONS: WikiRelationType[] = [
  { rel: 'CAUSES', from: ANY_TAG, to: ANY_TAG, notes: 'The subject led to the target' },
  { rel: 'SUPPORTS', from: ANY_TAG, to: ANY_TAG, notes: 'The subject is evidence for the target' },
  { rel: 'CONTRADICTS', from: ANY_TAG, to: ANY_TAG, notes: 'The subject conflicts with the target' },
  { rel: 'DEPENDS_ON', from: ANY_TAG, to: ANY_TAG, notes: 'The subject needs the target to hold' },
];

/**
 * Parse the `## Relations` section of a SCHEMA.md text.
 * Returns null when the section is absent, which means the wiki is not in graph mode.
 */
export function parseRelationSchema(text: string): WikiRelationSchema | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === '## Relations');
  if (start === -1) return null;

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const section = lines.slice(start + 1, end);

  const relations: WikiRelationType[] = [];
  for (const raw of section) {
    const line = raw.trim();
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
    if (cells.length < 3 || cells[0] === 'Relation' || cells.every(cell => /^:?-+:?$/.test(cell))) continue;
    const [rel, from, to, notes = ''] = cells;
    // The table names a relation as it is written: a lowercase name is not a relation, as before.
    if (relationNameOf(rel) !== rel) continue;
    relations.push({ rel, from, to, notes });
  }

  return { relations };
}

/** Read the relation schema of a wiki root. Null when there is no SCHEMA.md or no Relations section. */
export function readRelationSchema(root: WikiRoot): WikiRelationSchema | null {
  const schemaPath = join(getWikiDir(root), SCHEMA_FILE);
  if (!existsSync(schemaPath)) return null;
  return parseRelationSchema(readFileSync(schemaPath, 'utf-8'));
}

/**
 * relation_types from `.omc/wiki/ontology.json`, if that file exists and has the list.
 * Used only to report vocabulary drift against the SCHEMA.md table.
 */
export function readOntologyRelationTypes(root: string): string[] | null {
  const ontologyPath = join(getWikiDir(root), 'ontology.json');
  if (!existsSync(ontologyPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(ontologyPath, 'utf-8'));
    const types = (parsed as { relation_types?: unknown } | null)?.relation_types;
    return Array.isArray(types) && types.every(t => typeof t === 'string') ? types : null;
  } catch {
    return null;
  }
}

/**
 * The relation schema when graph mode is on: OMC_WIKI_GRAPH=1 and SCHEMA.md has a Relations section.
 * Null means graph mode is off for this wiki.
 */
export function readGraphSchema(root: string): WikiRelationSchema | null {
  return process.env.OMC_WIKI_GRAPH === '1' ? readRelationSchema(root) : null;
}

/**
 * The relation table of the wiki: its own Relations table when it has a relation, otherwise the built-in relations.
 * Needs no environment switch.
 */
export function activeRelationSchema(root: WikiRoot): WikiRelationSchema {
  const own = readRelationSchema(root);
  return own && own.relations.length > 0 ? own : { relations: BUILT_IN_RELATIONS };
}

/**
 * Check proposed relations against the schema and the pages they touch.
 * Each one is accepted or rejected with a reason; a rejection never stops the page write.
 * `page` is the page as it will be written, so its tags and content are the merged ones.
 */
export function checkRelations(
  root: WikiRoot,
  schema: WikiRelationSchema,
  page: WikiPage,
  inputs: WikiRelationInput[],
  defaultSource: string | undefined,
): { accepted: WikiRelation[]; rejected: WikiRejectedRelation[] } {
  const accepted: WikiRelation[] = [];
  const rejected: WikiRejectedRelation[] = [];
  for (const input of inputs) {
    const outcome = checkRelation(root, schema, page, input, defaultSource);
    if (typeof outcome === 'string') rejected.push({ rel: input.rel, to: input.to, reason: outcome });
    else accepted.push(outcome);
  }
  return { accepted, rejected };
}

/**
 * The refusal reason when the relation table does not allow a relation of this name from a subject with subjectTags to a target:
 * the subject has the domain tag of the relation, and the target the range tag. A name the table lacks has no tags. readTargetTags
 * gives the tags of the target, or null when there is no such target, which is refused after the domain check. Null when allowed.
 */
export function relationTableRefusal(
  schema: WikiRelationSchema,
  rel: string,
  subjectTags: readonly string[],
  readTargetTags: () => readonly string[] | null,
): string | null {
  const type = schema.relations.find(relation => relation.rel === rel);
  const from = type?.from ?? ANY_TAG;
  const to = type?.to ?? ANY_TAG;
  if (from !== ANY_TAG && !subjectTags.includes(from)) return `domain: subject page lacks tag ${from}`;
  const targetTags = readTargetTags();
  if (targetTags === null) return 'target page not found';
  if (to !== ANY_TAG && !targetTags.includes(to)) return `range: target page lacks tag ${to}`;
  return null;
}

function checkRelation(
  root: WikiRoot,
  schema: WikiRelationSchema,
  page: WikiPage,
  input: WikiRelationInput,
  defaultSource: string | undefined,
): WikiRelation | string {
  if (!schema.relations.some(r => r.rel === input.rel)) return `relation type not in schema: ${input.rel}`;

  const targetFilename = resolvePageReference(root, input.to);
  const refusal = relationTableRefusal(
    schema,
    input.rel,
    page.frontmatter.tags,
    () => readPage(root, targetFilename)?.frontmatter.tags ?? null,
  );
  if (refusal !== null) return refusal;

  const source = input.source || defaultSource;
  if (!input.evidence || !source) return 'missing evidence or source';
  if (!page.content.includes(input.evidence)) return 'evidence not found';

  return {
    rel: input.rel,
    to: targetFilename,
    source,
    evidence: input.evidence,
    ...(input.since ? { since: input.since } : {}),
    ...(input.confidence ? { confidence: input.confidence } : {}),
  };
}

/** Add accepted relations to the existing ones, skipping exact duplicates (same rel, target and evidence). */
export function addRelations(existing: WikiRelation[], accepted: WikiRelation[]): WikiRelation[] {
  const keys = new Set(existing.map(relationKey));
  const merged = [...existing];
  for (const relation of accepted) {
    const key = relationKey(relation);
    if (keys.has(key)) continue;
    keys.add(key);
    merged.push(relation);
  }
  return merged;
}

function relationKey(relation: WikiRelation): string {
  return JSON.stringify([relation.rel, relation.to, relation.evidence]);
}

/**
 * The schema an explicit link is checked against. A link may name any relation: a name the wiki's table has keeps the table's
 * domain and range tags, and any other name has none.
 */
function linkSchema(schema: WikiRelationSchema, rel: string): WikiRelationSchema {
  if (schema.relations.some(type => type.rel === rel)) return schema;
  return { relations: [...schema.relations, { rel, from: ANY_TAG, to: ANY_TAG, notes: 'Any name an explicit link gives' }] };
}

export interface RelationLinkInput {
  /** Filename of the entry the relation is stored on */
  page: string;
  /** Relation name, case-insensitive: any name of uppercase letters, digits and underscores, e.g. causes or contradicts */
  rel: string;
  /** Title or filename of the target entry */
  to: string;
  /** Quote from the entry that states the relation; it must appear in the entry text */
  evidence: string;
}

/**
 * The refusal reason when the page has a relations line the parser does not read, otherwise undefined.
 * Such a line (block YAML, unquoted flow YAML, or an entry without `source`) is kept as raw text. Writing a new list
 * next to it would leave two relations lines, or drop the raw one, so every write that sets relations refuses.
 */
export function unreadableRelationsReason(page: WikiPage): string | undefined {
  return page.frontmatter.extra?.some(line => /^relations\s*:/.test(line))
    ? 'relations line in page is not valid JSON; fix it by hand'
    : undefined;
}

/**
 * Store one relation on an entry, under the wiki lock. Throws with the reason when the relation is refused.
 * Returns added: false, and writes nothing, when the same relation is already stored.
 */
export function linkPage(root: WikiRoot, input: RelationLinkInput): { relation: WikiRelation; added: boolean } {
  return withWikiLock(root, () => {
    const page = readRelationPage(root, input.page);
    const unreadable = unreadableRelationsReason(page);
    if (unreadable) throw new Error(unreadable);
    const target = resolvePageReference(root, input.to);
    if (target === page.filename) throw new Error('an entry cannot relate to itself');

    const rel = relationNameOf(input.rel);
    if (rel === null) throw new Error(`relation name not allowed: ${normalizeRelationName(input.rel)}`);
    const { accepted, rejected } = checkRelations(
      root,
      linkSchema(activeRelationSchema(root), rel),
      page,
      [{ rel, to: input.to, evidence: input.evidence }],
      LINK_SOURCE,
    );
    if (accepted.length === 0) throw new Error(`relation refused: ${rejected[0].reason}`);

    const existing = page.frontmatter.relations ?? [];
    const relations = addRelations(existing, accepted);
    if (relations.length === existing.length) return { relation: accepted[0], added: false };
    writeRelationsUnsafe(root, page, relations, 'link');
    return { relation: accepted[0], added: true };
  });
}

/**
 * Remove every stored relation of one name to one target from an entry, under the wiki lock. The target may be gone
 * already: it is matched by the filename stored with the relation. Throws when the entry has no such relation.
 * Returns how many were removed.
 */
export function unlinkPage(root: WikiRoot, input: Omit<RelationLinkInput, 'evidence'>): number {
  return withWikiLock(root, () => {
    const page = readRelationPage(root, input.page);
    const unreadable = unreadableRelationsReason(page);
    if (unreadable) throw new Error(unreadable);
    const rel = normalizeRelationName(input.rel);
    const targets = new Set([input.to, resolvePageReference(root, input.to)]);
    const existing = page.frontmatter.relations ?? [];
    const kept = existing.filter(relation => relation.rel !== rel || !targets.has(relation.to));
    const removed = existing.length - kept.length;
    if (removed === 0) throw new Error(`no relation ${rel} to ${input.to} on ${input.page}`);
    writeRelationsUnsafe(root, page, kept, 'unlink');
    return removed;
  });
}

function normalizeRelationName(rel: string): string {
  return rel.trim().toUpperCase();
}

function readRelationPage(root: WikiRoot, filename: string): WikiPage {
  const page = readPage(root, filename);
  if (!page) throw new Error(`entry not found: ${filename}`);
  return page;
}

/**
 * Write the page with the given relations; MUST be called inside withWikiLock. The text is the same, so `updated` stays: the reverie
 * import reads a changed `updated` as an edit of the text by hand.
 */
function writeRelationsUnsafe(root: WikiRoot, page: WikiPage, relations: WikiRelation[], op: string): void {
  writePageUnsafe(root, {
    ...page,
    frontmatter: { ...page.frontmatter, relations },
  }, { op });
}
