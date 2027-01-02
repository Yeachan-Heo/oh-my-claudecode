/**
 * Maps a reverie snapshot (see reverie-db.ts) to wiki pages for the import. Nothing is read from or written to disk and no clock is
 * consulted, so the same snapshot gives the same result, whatever the order of its rows.
 *
 * Every source field ends up on a page, in the local import journal, or in `omitted` with the reason it was left out. A page keeps
 * its source in `imported_from`. A body that ends with `(plik: <absolute path>)` also keeps that file as a `mirror:` source, in the
 * form the `mirrors` argument of memory_save gives. Unlike memory_save, the import does not check that the file is there, so a file
 * that is not there makes the page `missing`, and recall leaves the page out. The journal keeps the values that stay local: the key,
 * the source digest, the page name, `accessed_at`. Names, dates and tags follow src/hooks/wiki: titleToSlug names the page, and
 * serializePage writes it.
 */
import { serializePage, titleToSlug } from '../../hooks/wiki/storage.js';
import {
  WIKI_SCHEMA_VERSION,
  type WikiCategory,
  type WikiImportedFrom,
  type WikiPage,
  type WikiPageFrontmatter,
} from '../../hooks/wiki/types.js';
import { MIRROR_SOURCE_PREFIX } from '../memory/source-presence.js';
import { normalizedDigest } from './imported.js';
import {
  type ReverieEntity,
  type ReverieEpisode,
  type ReverieFact,
  type ReverieNote,
  type ReverieSnapshot,
  stableKey,
} from './reverie-db.js';

const REVERIE_SYSTEM = 'reverie';
const PAGE_CATEGORY: WikiCategory = 'reference';
/** Characters of the text that start a title when the source has no title. */
const TITLE_HEAD_CHARS = 60;
/** Characters at the end of the source id that close such a title. */
const TITLE_ID_CHARS = 8;
/** Characters of the key digest that tell apart two pages with the same name. */
const KEY_DIGEST_CHARS = 12;
/** Confidence at or above which a page is `high`, and at or above which it is `medium`. Below the second it is `low`. */
const CONFIDENCE_HIGH_FROM = 0.8;
const CONFIDENCE_MEDIUM_FROM = 0.5;
const CONTENT_HASH_REASON = 'the reverie content hash is not kept; the source digest covers the content';
const ENTITY_TIME_REASON = 'the entity has no creation time, and its page needs one';
const ROLE_REASON = 'the mention role is not kept; the entity name goes to about';
const LOOP_REASON = 'replacement loop; no replacement is made';
const NOT_IMPORTED_REASON = 'replacement target was not imported';
const MISSING_TARGET_REASON = 'replacement target is missing from the database';
const FACT_NOT_IMPORTED_REASON = 'the replaced fact has no imported page';
const SAME_NAME_REASON = 'another entity with this name is already in about; one name is kept';
const NOT_FINITE_REASON = 'the source number is infinite; JSON cannot hold it, so it is left out';
/** The text that ends a body when the body mirrors a file: `(plik: <path>)`. */
const MIRROR_MARK = '(plik: ';
/** A path that starts at a root: a slash, a Windows drive (`C:\` or `C:/`) or a share (`\\`). */
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

export type ReverieConfidence = 'high' | 'medium' | 'low';

/**
 * A replacement to apply with runWikiLifecycle: page `from` is replaced by page `to`. Both are page filenames.
 * The list is in the order to apply it. Applying a replacement makes `from` inactive, so every replacement into `from`
 * (one whose `to` is `from`) comes before it. A chain runs from its oldest link to its newest, and `to` is still active
 * when it is used.
 */
export interface ReverieReplacement {
  from: string;
  to: string;
}

/** A link between two imported pages. `from` and `to` are page filenames; `type` is the reverie edge or link type. */
export interface ReverieLink {
  from: string;
  to: string;
  type: string;
}

/** The values that stay in the local import journal, never in a page. */
export interface ReverieJournalEntry {
  key: string;
  sourceDigest: string;
  page: string;
  accessedAt: string | null;
}

/** The other end of a link that did not reach a page: the target id and the edge or link type. */
export interface ReverieOmissionLink {
  to: string;
  type: string;
}

/**
 * A source field or row that did not reach a page. `field` is null when the whole row was left out. `link` is set for an
 * edge or a legacy link, and names its other end.
 */
export interface ReverieOmission {
  table: string;
  id: string | null;
  field: string | null;
  reason: string;
  link?: ReverieOmissionLink;
  /** The memory that a mention belongs to, for an entity_mentions row that did not reach its page. */
  memory?: string;
}

export interface ReverieMapping {
  pages: WikiPage[];
  replacements: ReverieReplacement[];
  links: ReverieLink[];
  journal: ReverieJournalEntry[];
  omitted: ReverieOmission[];
  /** Notes from the reader: values that were kept although they are wrong. */
  notes: ReverieNote[];
}

type Layer = 'fact' | 'episode' | 'entity';

const TABLE_OF: Record<Layer, string> = { fact: 'facts', episode: 'episodes', entity: 'entities' };

interface Draft {
  layer: Layer;
  id: string;
  key: string;
  /** Page title, as written on the page. The page name adds the key digest to it. */
  title: string;
  body: string;
  tags: string[];
  /** UTC creation time; the page's `created` and `updated`. */
  created: string;
  validFrom: string | null;
  subtype: string | null;
  source: string | null;
  confidence: number | null;
  supersededBy: string | null;
  accessedAt: string | null;
  /** The source values the source digest covers, in a fixed order. */
  own: unknown[];
  /** Entity names from mentions, as written in the source. */
  about: string[];
  /** Links of the source entry, as `imported_from.edges` records. */
  edges: Array<Record<string, string | number>>;
  filename: string;
}

type Index = Map<string, Draft[]>;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sorts by the JSON of a tuple, so the order depends on the values only and never on the input order. */
function sortBy<T>(items: readonly T[], sortKey: (item: T) => unknown[]): T[] {
  return items
    .map((item) => ({ item, text: JSON.stringify(sortKey(item)) }))
    .sort((a, b) => compareText(a.text, b.text))
    .map(({ item }) => item);
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  return groups;
}

/** The text with every run of whitespace as one space and no outer space. */
function flat(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function idTail(id: string): string {
  return Array.from(id).slice(-TITLE_ID_CHARS).join('');
}

function titleOf(text: string, id: string): string {
  const head = Array.from(flat(text)).slice(0, TITLE_HEAD_CHARS).join('').trimEnd();
  return [head, idTail(id)].filter((part) => part !== '').join(' ');
}

function typeTags(subtype: string | null): string[] {
  return subtype === null || subtype.trim() === '' ? [] : [`type:${subtype}`];
}

/** Empty tags are left out: the page reader drops them, so they would not read back as written. */
function uniqueTags(tags: readonly string[]): string[] {
  return [...new Set(tags)].filter((tag) => tag !== '');
}

function confidenceLevel(value: number | null): ReverieConfidence {
  // A page without a confidence gets the default of src/hooks/wiki/storage.ts.
  if (value === null) return 'medium';
  if (value >= CONFIDENCE_HIGH_FROM) return 'high';
  return value >= CONFIDENCE_MEDIUM_FROM ? 'medium' : 'low';
}

function edgeRecord(
  to: string,
  type: string,
  weight: number | null,
  createdAt: string | null,
): Record<string, string | number> {
  return {
    to,
    type,
    ...(weight === null ? {} : { weight }),
    ...(createdAt === null ? {} : { created_at: createdAt }),
  };
}

function factDraft(fact: ReverieFact, omitted: ReverieOmission[]): Draft {
  omitted.push({ table: 'facts', id: fact.id, field: 'content_hash', reason: CONTENT_HASH_REASON });
  const confidence = fact.confidence === null || Number.isFinite(fact.confidence) ? fact.confidence : null;
  if (confidence === null && fact.confidence !== null) {
    omitted.push({ table: 'facts', id: fact.id, field: 'confidence', reason: NOT_FINITE_REASON });
  }
  return {
    layer: 'fact',
    id: fact.id,
    key: fact.key,
    title: titleOf(fact.content, fact.id),
    body: fact.content,
    tags: uniqueTags([...fact.tags, ...typeTags(fact.subtype)]),
    created: fact.createdAt,
    validFrom: fact.validFrom,
    subtype: fact.subtype,
    source: fact.source,
    confidence,
    supersededBy: fact.supersededBy,
    accessedAt: fact.accessedAt,
    own: [
      fact.id,
      fact.content,
      fact.contentHash,
      fact.subtype,
      fact.source,
      confidence,
      fact.validFrom,
      fact.supersededBy,
      fact.createdAt,
      fact.tags,
    ],
    about: [],
    edges: [],
    filename: '',
  };
}

function episodeParts(episode: ReverieEpisode): Array<[string, string | null]> {
  return [
    ['Situation', episode.situation],
    ['Action', episode.action],
    ['Outcome', episode.outcome],
    ['Preemptive', episode.preemptive],
  ];
}

function episodeDraft(episode: ReverieEpisode, omitted: ReverieOmission[]): Draft {
  omitted.push({ table: 'episodes', id: episode.id, field: 'content_hash', reason: CONTENT_HASH_REASON });
  // Empty parts are left out of the body; they hold no value, so nothing is lost.
  const filled = episodeParts(episode).flatMap(([name, text]) =>
    text === null || text.trim() === '' ? [] : [[name, text.trim()] as const],
  );
  return {
    layer: 'episode',
    id: episode.id,
    key: episode.key,
    title: titleOf(filled.map(([, text]) => text).join(' '), episode.id),
    body: filled.map(([name, text]) => `## ${name}\n\n${text}`).join('\n\n'),
    tags: uniqueTags([...episode.tags, 'type:episode']),
    created: episode.createdAt,
    validFrom: null,
    subtype: null,
    source: null,
    confidence: null,
    supersededBy: null,
    accessedAt: episode.accessedAt,
    own: [
      episode.id,
      episode.situation,
      episode.action,
      episode.outcome,
      episode.preemptive,
      episode.contentHash,
      episode.createdAt,
      episode.tags,
    ],
    about: [],
    edges: [],
    filename: '',
  };
}

function entityDraft(entity: ReverieEntity, omitted: ReverieOmission[]): Draft | null {
  const createdAt = entity.createdAt;
  if (createdAt === null) {
    omitted.push({ table: 'entities', id: entity.id, field: null, reason: ENTITY_TIME_REASON });
    return null;
  }
  const name = flat(entity.name);
  return {
    layer: 'entity',
    id: entity.id,
    key: stableKey('entity', entity.id, createdAt),
    title: name === '' ? idTail(entity.id) : name,
    body: '',
    tags: [`entity:${entity.entityType}`],
    created: createdAt,
    validFrom: null,
    subtype: null,
    source: null,
    confidence: null,
    supersededBy: null,
    accessedAt: null,
    own: [entity.id, entity.name, entity.entityType, createdAt],
    about: [],
    edges: [],
    filename: '',
  };
}

/**
 * True when every parenthesis of the path closes one it opened before it, so the bracket that ends the text closes the marker.
 * A marker in the middle of a sentence is then not read as a mirror: its path would end early and leave a `)` open.
 */
function balancedParentheses(text: string): boolean {
  let depth = 0;
  for (const char of text) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/**
 * The file a body mirrors: the absolute path of a `(plik: <path>)` that ends the text, after a space or at the start. A marker in
 * the middle of the text, or one with a relative or padded path, is plain text. A path with a comma is plain text too: a comma may
 * end the path and start a note after it, and without reading the disk the two cannot be told apart, so no path is cut from it.
 * The body is not changed.
 */
function mirrorPathOf(body: string): string | null {
  const text = body.trimEnd();
  if (!text.endsWith(')')) return null;
  const start = text.lastIndexOf(MIRROR_MARK);
  if (start === -1 || (start > 0 && !/\s/.test(text.charAt(start - 1)))) return null;
  const path = text.slice(start + MIRROR_MARK.length, -1);
  const mirrors =
    ABSOLUTE_PATH.test(path) &&
    path === path.trim() &&
    !/\p{Cc}/u.test(path) &&
    !path.includes(',') &&
    balancedParentheses(path);
  return mirrors ? path : null;
}

function keyDigest(draft: Draft): string {
  return draft.key.slice(0, KEY_DIGEST_CHARS);
}

/**
 * Gives each draft its page name: its title and its key digest, so the name depends on the draft alone and not on the other
 * drafts. A name that is still taken, which needs two drafts with the same title and the same key digest, is left out; the first
 * draft in the order of `drafts` keeps it.
 */
function placeFilenames(drafts: Draft[], omitted: ReverieOmission[]): Draft[] {
  const placed: Draft[] = [];
  const taken = new Set<string>();
  for (const draft of drafts) {
    const filename = titleToSlug(`${draft.title} ${keyDigest(draft)}`);
    if (taken.has(filename)) {
      omitted.push({
        table: TABLE_OF[draft.layer],
        id: draft.id,
        field: null,
        reason: 'the page name is taken by another import, even with the key digest',
      });
      continue;
    }
    taken.add(filename);
    draft.filename = filename;
    placed.push(draft);
  }
  return placed;
}

function indexBy(drafts: readonly Draft[]): Index {
  return groupBy(drafts, (draft) => draft.id);
}

/** The one draft with this id, or undefined when there is none or more than one. */
function single(index: Index, id: string): Draft | undefined {
  const found = index.get(id);
  return found !== undefined && found.length === 1 ? found[0] : undefined;
}

function missingReason(index: Index, id: string): string {
  return index.has(id) ? 'more than one imported item has this id' : 'no imported page has this id';
}

/** The page for one draft: its frontmatter, its `imported_from` and the digest of the page as written. */
function buildPage(draft: Draft, sourceDigest: string): WikiPage {
  const mirror = mirrorPathOf(draft.body);
  const importedFrom: WikiImportedFrom = {
    system: REVERIE_SYSTEM,
    id: draft.id,
    layer: draft.layer,
    ...(draft.subtype === null ? {} : { subtype: draft.subtype }),
    created_at: draft.created,
    ...(draft.validFrom === null ? {} : { valid_from: draft.validFrom }),
    ...(draft.source === null ? {} : { source: draft.source }),
    ...(draft.confidence === null ? {} : { confidence: draft.confidence }),
    ...(draft.supersededBy === null ? {} : { superseded_by: draft.supersededBy }),
    ...(draft.edges.length === 0
      ? {}
      : { edges: [...draft.edges].sort((a, b) => compareText(JSON.stringify(a), JSON.stringify(b))) }),
    source_digest: sourceDigest,
  };
  const frontmatter: WikiPageFrontmatter = {
    title: draft.title,
    tags: draft.tags,
    created: draft.created,
    updated: draft.created,
    sources: mirror === null ? [] : [`${MIRROR_SOURCE_PREFIX}${mirror}`],
    links: [],
    category: PAGE_CATEGORY,
    confidence: confidenceLevel(draft.confidence),
    schemaVersion: WIKI_SCHEMA_VERSION,
    origin: 'imported',
    ...(draft.validFrom === null ? {} : { valid_from: draft.validFrom }),
    ...(draft.about.length === 0 ? {} : { about: [...new Set(draft.about)].sort(compareText) }),
    imported_from: importedFrom,
  };
  const unsigned: WikiPage = { filename: draft.filename, frontmatter, content: draft.body };
  const pageDigest = normalizedDigest(serializePage(unsigned));
  return {
    ...unsigned,
    frontmatter: { ...frontmatter, imported_from: { ...importedFrom, page_digest: pageDigest } },
  };
}

/**
 * Orders replacements for runWikiLifecycle, which needs the page a replacement keeps to be active. A replacement makes its
 * `from` page inactive, so each replacement into that page comes first: a chain runs from its oldest link to its newest.
 * Links at the same depth keep the order of their names, so the result does not depend on the input order.
 */
function orderReplacements(replacements: ReverieReplacement[]): ReverieReplacement[] {
  const sorted = sortBy(replacements, (replacement) => [replacement.from, replacement.to]);
  const intoPage = groupBy(sorted, (replacement) => replacement.to);
  const depths = new Map<ReverieReplacement, number>();
  const depthOf = (replacement: ReverieReplacement): number => {
    const known = depths.get(replacement);
    if (known !== undefined) return known;
    let depth = 0;
    for (const older of intoPage.get(replacement.from) ?? []) depth = Math.max(depth, depthOf(older) + 1);
    depths.set(replacement, depth);
    return depth;
  };
  return sorted
    .map((replacement) => ({ replacement, depth: depthOf(replacement) }))
    .sort((a, b) => a.depth - b.depth)
    .map(({ replacement }) => replacement);
}

/** Maps a reverie snapshot to wiki pages, replacements, links, journal values and omissions. */
export function mapReverieSnapshot(snapshot: ReverieSnapshot): ReverieMapping {
  const facts = sortBy(snapshot.facts, (fact) => [fact.key, fact.id]);
  const episodes = sortBy(snapshot.episodes, (episode) => [episode.key, episode.id]);
  const entities = sortBy(snapshot.entities, (entity) => [entity.id]);
  const mentions = sortBy(snapshot.mentions, (mention) => [mention.memoryId, mention.entityId, mention.role]);
  const edges = sortBy(snapshot.edges, (edge) => [edge.srcId, edge.dstId, edge.edgeType, edge.weight, edge.createdAt]);
  const legacyLinks = sortBy(snapshot.legacyLinks, (link) => [link.factId, link.episodeId, link.linkType]);
  const supersessions = sortBy(snapshot.supersessions, (supersession) => [supersession.from, supersession.to]);
  const notes = sortBy(snapshot.notes, (note) => [note.table, note.id, note.field, note.reason]);

  const omitted: ReverieOmission[] = snapshot.skipped.map((skip) => ({
    table: skip.table,
    id: skip.id,
    field: null,
    reason: skip.reason,
  }));
  const omit = (
    table: string,
    id: string | null,
    field: string | null,
    reason: string,
    link?: ReverieOmissionLink,
  ): void => {
    omitted.push({ table, id, field, reason, ...(link === undefined ? {} : { link }) });
  };

  const drafts: Draft[] = [];
  for (const fact of facts) drafts.push(factDraft(fact, omitted));
  for (const episode of episodes) drafts.push(episodeDraft(episode, omitted));
  for (const entity of entities) {
    const draft = entityDraft(entity, omitted);
    if (draft !== null) drafts.push(draft);
  }
  const placed = placeFilenames(drafts, omitted);

  const factIndex = indexBy(placed.filter((draft) => draft.layer === 'fact'));
  const entityIndex = indexBy(placed.filter((draft) => draft.layer === 'entity'));
  const memoryIndex = indexBy(placed.filter((draft) => draft.layer !== 'entity'));
  const anyIndex = indexBy(placed);

  // A mention keeps its entity name on the page even when the entity has no page of its own; that entity is in omitted.
  const entityById = new Map(entities.map((entity): [string, ReverieEntity] => [entity.id, entity]));
  const namedBy = new Map<string, string>();
  for (const mention of mentions) {
    const memory = single(memoryIndex, mention.memoryId);
    const entity = entityById.get(mention.entityId);
    if (memory === undefined) {
      omit('entity_mentions', mention.memoryId, 'memory_id', missingReason(memoryIndex, mention.memoryId));
    }
    if (entity === undefined) {
      omit('entity_mentions', mention.entityId, 'entity_id', missingReason(entityIndex, mention.entityId));
    }
    if (memory === undefined || entity === undefined) continue;
    // An entity with no name is named by the tail of its id, as its page is titled, so the mention still names it.
    const label = flat(entity.name) || idTail(entity.id);
    if (label !== '') {
      const nameKey = `${memory.id}\n${label}`;
      const holder = namedBy.get(nameKey);
      if (holder === undefined) {
        namedBy.set(nameKey, mention.entityId);
        memory.about.push(label);
      } else if (holder !== mention.entityId) {
        omitted.push({
          table: 'entity_mentions',
          id: mention.entityId,
          field: 'name',
          reason: SAME_NAME_REASON,
          memory: mention.memoryId,
        });
      }
    }
    if (mention.role !== null) omit('entity_mentions', mention.memoryId, 'role', ROLE_REASON);
  }

  const links: ReverieLink[] = [];
  for (const edge of edges) {
    const source = single(anyIndex, edge.srcId);
    if (source === undefined) {
      omit('memory_edges', edge.srcId, 'src_id', missingReason(anyIndex, edge.srcId), {
        to: edge.dstId,
        type: edge.edgeType,
      });
      continue;
    }
    // An infinite weight would read back as null and break imported_from: it is left out, as an infinite confidence is.
    const weight = edge.weight === null || Number.isFinite(edge.weight) ? edge.weight : null;
    if (weight === null && edge.weight !== null) {
      omit('memory_edges', edge.srcId, 'weight', NOT_FINITE_REASON, { to: edge.dstId, type: edge.edgeType });
    }
    source.edges.push(edgeRecord(edge.dstId, edge.edgeType, weight, edge.createdAt));
    const target = single(anyIndex, edge.dstId);
    if (target !== undefined) links.push({ from: source.filename, to: target.filename, type: edge.edgeType });
  }

  for (const link of legacyLinks) {
    const fact = single(factIndex, link.factId);
    if (fact === undefined) {
      omit('fact_episode_links', link.factId, 'fact_id', missingReason(factIndex, link.factId), {
        to: link.episodeId,
        type: link.linkType,
      });
      continue;
    }
    fact.edges.push({ to: link.episodeId, type: link.linkType });
    const target = single(anyIndex, link.episodeId);
    if (target !== undefined) links.push({ from: fact.filename, to: target.filename, type: link.linkType });
  }

  const cycleIds = new Set(snapshot.chains.cycles.flatMap((cycle) => cycle));
  // A skipped fact is still in the database; only a target that is absent from it is reported as missing.
  const snapshotFactIds = new Set([
    ...snapshot.facts.map((fact) => fact.id),
    ...snapshot.skipped.flatMap((skip) => (skip.table === 'facts' && skip.id !== null ? [skip.id] : [])),
  ]);
  const replacements: ReverieReplacement[] = [];
  for (const supersession of supersessions) {
    const from = single(factIndex, supersession.from);
    const to = single(factIndex, supersession.to);
    if (cycleIds.has(supersession.from)) {
      omit('facts', supersession.from, 'superseded_by', LOOP_REASON);
    } else if (from === undefined) {
      omit('facts', supersession.from, 'superseded_by', FACT_NOT_IMPORTED_REASON);
    } else if (to === undefined) {
      const reason = snapshotFactIds.has(supersession.to) ? NOT_IMPORTED_REASON : MISSING_TARGET_REASON;
      omit('facts', supersession.from, 'superseded_by', reason);
    } else {
      replacements.push({ from: from.filename, to: to.filename });
    }
  }

  const mentionsByMemory = groupBy(mentions, (mention) => mention.memoryId);
  const edgesBySource = groupBy(edges, (edge) => edge.srcId);
  const legacyByFact = groupBy(legacyLinks, (link) => link.factId);
  const entityNames = new Map(entities.map((entity): [string, string] => [entity.id, entity.name]));

  const pages: WikiPage[] = [];
  const journal: ReverieJournalEntry[] = [];
  for (const draft of sortBy(placed, (item) => [item.filename])) {
    const sourceDigest = normalizedDigest(
      JSON.stringify([
        draft.layer,
        draft.own,
        draft.layer === 'entity'
          ? []
          : (mentionsByMemory.get(draft.id) ?? []).map((mention) => [
              mention.entityId,
              entityNames.get(mention.entityId) ?? null,
              mention.role,
            ]),
        (edgesBySource.get(draft.id) ?? []).map((edge) => [edge.dstId, edge.edgeType, edge.weight, edge.createdAt]),
        draft.layer === 'fact'
          ? (legacyByFact.get(draft.id) ?? []).map((link) => [link.episodeId, link.linkType])
          : [],
      ]),
    );
    pages.push(buildPage(draft, sourceDigest));
    journal.push({
      key: draft.key,
      sourceDigest,
      page: draft.filename,
      accessedAt: draft.accessedAt,
    });
  }

  return {
    pages,
    replacements: orderReplacements(replacements),
    links: sortBy(links, (link) => [link.from, link.to, link.type]),
    journal,
    omitted: sortBy(omitted, (item) => [
      item.table,
      item.id,
      item.field,
      item.reason,
      item.link?.to ?? null,
      item.link?.type ?? null,
      item.memory ?? null,
    ]),
    notes,
  };
}
