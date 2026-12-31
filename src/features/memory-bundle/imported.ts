/**
 * The shared store of the imports from other memories (host auto memory, watch roots, provider APIs, Codex folder): each imported item
 * becomes a wiki page. A per-provider state file `<memory .omc>/state/memory-import/<provider>.json` keeps, for each source, the key of the
 * version last stored. A repeat import stores nothing new, and a file that goes back to an earlier version is stored again.
 *
 * One source owns the pages it wrote. A page of the same title written by another source, or a file that is not a readable page, is
 * never replaced: the new item takes the title with a number, as `title (2)`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { STATE_KEYS } from '../../hooks/wiki/lifecycle.js';
import { getWikiDir, readPage, resolvePageFilename, updateIndexUnsafe, withWikiLock, writePageUnsafe } from '../../hooks/wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import { assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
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

function stateFile(omcRoot: string, provider: string): string {
  return join(omcRoot, 'state', 'memory-import', `${provider}.json`);
}

/** The key of the version last stored, per source. A missing or unreadable file means nothing is known as imported. */
function readVersions(file: string): Map<string, string> {
  const versions = new Map<string, string>();
  if (!existsSync(file)) return versions;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { versions?: unknown };
    if (parsed.versions !== null && typeof parsed.versions === 'object') {
      for (const [source, key] of Object.entries(parsed.versions as Record<string, unknown>)) {
        if (typeof key === 'string') versions.set(source, key);
      }
    }
  } catch {
    // An unreadable state file: the items are stored again, and each replaces only the page of its own source.
  }
  return versions;
}

/** The key last stored for each source of a provider. */
export function importedVersions(projectRoot: string, provider: string): Map<string, string> {
  return readVersions(stateFile(memoryOmcRootOf(projectRoot), provider));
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
function pageFor(projectRoot: string, item: ImportItem, now: string): WikiPage {
  const wikiDir = getWikiDir(projectRoot);
  for (let attempt = 1; attempt <= MAX_TITLE_ATTEMPTS; attempt++) {
    const title = attempt === 1 ? item.title : `${item.title} (${attempt})`;
    const filename = resolvePageFilename(projectRoot, title);
    if (!existsSync(join(wikiDir, filename))) return pageOf(filename, title, item, now);
    const owner = readPage(projectRoot, filename);
    if (owner !== null && (owner.frontmatter.sources ?? []).includes(item.source)) {
      return renewedPage(pageOf(filename, title, item, now), owner);
    }
  }
  throw new Error(`no free wiki page for "${item.title}"`);
}

/** Stores the items whose version is new as wiki pages, and records the key of each stored version. */
export function storeImported(projectRoot: string, provider: string, items: ImportItem[]): StoreResult {
  const file = stateFile(memoryOmcRootOf(projectRoot), provider);
  const versions = readVersions(file);
  const pending = items.filter((item) => !isImported(versions, item));
  const unchanged = items.length - pending.length;
  if (pending.length === 0) return { written: 0, unchanged };
  // Before the first write: one text on the blacklist refuses every pending item.
  for (const item of pending) {
    try {
      assertNotBlacklisted(projectRoot, [item.title, item.content]);
    } catch (error) {
      // The source only: the title may be the blacklisted text itself.
      throw new Error(`${(error as Error).message} in import item ${item.source}`);
    }
  }
  const now = new Date().toISOString();
  withWikiLock(projectRoot, () => {
    for (const item of pending) {
      writePageUnsafe(projectRoot, pageFor(projectRoot, item, now));
      versions.set(item.source, item.key);
    }
    updateIndexUnsafe(projectRoot);
  });
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify({ versions: Object.fromEntries(versions) }, null, 2)}\n`);
  return { written: pending.length, unchanged };
}
