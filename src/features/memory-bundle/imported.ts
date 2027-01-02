/**
 * The shared store of the imports from other memories (host auto memory, watch roots, provider APIs, Codex folder): each imported item
 * becomes a wiki page. A per-provider state file keeps, for each source, the key of the version last stored and the path the source
 * was read from. The state lies beside the project's memory (`<memory .omc>/state/memory-import/<provider>.json`), or beside the global
 * library's wiki when the target is the library. A repeat import stores nothing new, and a file that goes back to an earlier version is
 * stored again.
 *
 * One source owns the pages it wrote. A page of the same title written by another source, or a file that is not a readable page, is
 * never replaced: the new item takes the title with a number, as `title (2)`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { STATE_KEYS } from '../../hooks/wiki/lifecycle.js';
import { getWikiDir, readPage, resolvePageFilename, updateIndexUnsafe, withWikiLock, type WikiRoot, writePageUnsafe } from '../../hooks/wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import { assertNotBlacklistedInWiki } from '../../lib/memory-guard/blacklist.js';
import { memoryOmcRootOf } from './collect.js';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';

export interface ImportItem {
  /** Identity of this version of the item. */
  key: string;
  /** The title of the page; a title taken by another source gets a number. */
  title: string;
  tags: string[];
  content: string;
  /** The source recorded in the page, as `import:<provider>:<short digest>`. A source owns the pages it wrote. */
  source: string;
  /** The file the item was read from. The state keeps it beside the version of the source. */
  path?: string;
  confidence?: 'high' | 'medium' | 'low';
}

export interface StoreResult {
  written: number;
  unchanged: number;
}

/** The number of titles tried for one item before giving up. */
const MAX_TITLE_ATTEMPTS = 1000;

/** SHA-256 of a text after the normalisation the imports share: no byte-order mark, LF line ends, outer whitespace removed. */
export function normalizedDigest(text: string): string {
  const normal = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  return createHash('sha256').update(normal).digest('hex');
}

/** The text an import keys, stores or sends: with OMC_PRIVATE_TAGS=1 its private blocks are removed first. */
export function importText(text: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(text) : text;
}

/** The import state of a provider, beside the wiki it writes into: the project's memory, or the state of the global library. */
function stateFileOf(target: WikiRoot, provider: string): string {
  const omcRoot = typeof target === 'string' ? memoryOmcRootOf(target) : dirname(target.wikiDir);
  return join(omcRoot, 'state', 'memory-import', `${provider}.json`);
}

/** What an import keeps of its sources: the key of the version last stored, and the path each source was read from. */
interface ImportState {
  versions: Map<string, string>;
  paths: Map<string, string>;
}

/** The string entries of one object of the state file; anything else is left out. */
function stringEntries(value: unknown): Map<string, string> {
  const entries = new Map<string, string>();
  if (value !== null && typeof value === 'object') {
    for (const [source, text] of Object.entries(value as Record<string, unknown>)) {
      if (typeof text === 'string') entries.set(source, text);
    }
  }
  return entries;
}

/** The state of a provider. A missing or unreadable file means nothing is known as imported. */
function readState(file: string): ImportState {
  const state: ImportState = { versions: new Map(), paths: new Map() };
  if (!existsSync(file)) return state;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { versions?: unknown; paths?: unknown };
    state.versions = stringEntries(parsed.versions);
    state.paths = stringEntries(parsed.paths);
  } catch {
    // An unreadable state file: the items are stored again, and each replaces only the page of its own source.
  }
  return state;
}

/** The key last stored for each source of a provider. */
export function importedVersions(target: WikiRoot, provider: string): Map<string, string> {
  return readState(stateFileOf(target, provider)).versions;
}

/** Whether this version of the item is the one last stored for its source. */
export function isImported(versions: Map<string, string>, item: Pick<ImportItem, 'key' | 'source'>): boolean {
  return versions.get(item.source) === item.key;
}

function pageOf(filename: string, title: string, item: ImportItem, now: string): WikiPage {
  const frontmatter: WikiPageFrontmatter = {
    title,
    tags: item.tags,
    created: now,
    updated: now,
    sources: [item.source],
    links: [],
    category: 'reference',
    confidence: item.confidence ?? 'medium',
    schemaVersion: 1,
  };
  return { filename, frontmatter, content: item.content.endsWith('\n') ? item.content : `${item.content}\n` };
}

/** The start of the text ingest adds to a page after it was written: mergePage (src/hooks/wiki/ingest.ts) appends each update after it. */
const APPENDED_SEPARATOR = '\n\n---\n\n## Update (';

/**
 * A new version of a source's own page. The text the source wrote is replaced; the owner's `## Update` blocks, tags, sources, recall
 * approval and lifecycle state are kept. A withdrawn or superseded page does not come back as active.
 */
function renewedPage(page: WikiPage, owner: WikiPage): WikiPage {
  const kept = owner.frontmatter;
  const state = STATE_KEYS.filter((key) => kept[key] !== undefined).map((key) => [key, kept[key]]);
  const at = owner.content.indexOf(APPENDED_SEPARATOR);
  const updates = at === -1 ? '' : owner.content.slice(at).trimEnd();
  return {
    ...page,
    frontmatter: {
      ...page.frontmatter,
      ...Object.fromEntries(state),
      tags: [...new Set([...kept.tags, ...page.frontmatter.tags])],
      sources: kept.sources,
      ...(kept.recall !== undefined ? { recall: kept.recall } : {}),
      ...(kept.recall_summary !== undefined ? { recall_summary: kept.recall_summary } : {}),
    },
    content: `${page.content.trimEnd()}${updates}\n`,
  };
}

/**
 * The page an item is written to: the page of its title when this source owns it (a new version), otherwise the first title of the
 * form `title (n)` that is free or owned by this source. Another source's page and an unreadable file are never replaced.
 */
function pageFor(target: WikiRoot, item: ImportItem, now: string): WikiPage {
  const wikiDir = getWikiDir(target);
  for (let attempt = 1; attempt <= MAX_TITLE_ATTEMPTS; attempt++) {
    const title = attempt === 1 ? item.title : `${item.title} (${attempt})`;
    const filename = resolvePageFilename(target, title);
    if (!existsSync(join(wikiDir, filename))) return pageOf(filename, title, item, now);
    const owner = readPage(target, filename);
    if (owner !== null && (owner.frontmatter.sources ?? []).includes(item.source)) {
      return renewedPage(pageOf(filename, title, item, now), owner);
    }
  }
  throw new Error(`no free wiki page for "${item.title}"`);
}

/** Stores the items whose version is new as wiki pages, and records the key and the path of each stored version. */
export function storeImported(target: WikiRoot, provider: string, items: ImportItem[]): StoreResult {
  const file = stateFileOf(target, provider);
  const state = readState(file);
  const pending = items.filter((item) => !isImported(state.versions, item));
  const unchanged = items.length - pending.length;
  if (pending.length === 0) return { written: 0, unchanged };
  // Before the first write: one text on the blacklist refuses every pending item.
  for (const item of pending) {
    try {
      assertNotBlacklistedInWiki(target, [item.title, item.content]);
    } catch (error) {
      // The source only: the title may be the blacklisted text itself.
      throw new Error(`${(error as Error).message} in import item ${item.source}`);
    }
  }
  const now = new Date().toISOString();
  withWikiLock(target, () => {
    for (const item of pending) {
      writePageUnsafe(target, pageFor(target, item, now));
      state.versions.set(item.source, item.key);
      if (item.path !== undefined) state.paths.set(item.source, item.path);
    }
    updateIndexUnsafe(target);
  });
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify({ versions: Object.fromEntries(state.versions), paths: Object.fromEntries(state.paths) }, null, 2)}\n`);
  return { written: pending.length, unchanged };
}
