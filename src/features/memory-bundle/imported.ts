/**
 * The shared store of the imports from other memories (host auto memory, watch roots, provider APIs): each imported item becomes a
 * wiki page, and a per-provider key list under `<omcRoot>/state/memory-import/<provider>.json` makes a repeat import store nothing new.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { updateIndexUnsafe, withWikiLock, writePageUnsafe, resolvePageFilename } from '../../hooks/wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

export interface ImportItem {
  /** Identity of this version of the item. A new key stores a new version of the page of the same title. */
  key: string;
  title: string;
  tags: string[];
  content: string;
  /** The source recorded in the page, as `import:<provider>:<short digest>`. */
  source: string;
  confidence?: 'high' | 'medium' | 'low';
}

export interface StoreResult {
  written: number;
  unchanged: number;
}

/** SHA-256 of a text after the normalisation the imports share: no byte-order mark, LF line ends, outer whitespace removed. */
export function normalizedDigest(text: string): string {
  const normal = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  return createHash('sha256').update(normal).digest('hex');
}

function keyFile(omcRoot: string, provider: string): string {
  return join(omcRoot, 'state', 'memory-import', `${provider}.json`);
}

function readKeys(file: string): string[] {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { keys?: unknown };
    return Array.isArray(parsed.keys) ? parsed.keys.filter((key): key is string => typeof key === 'string') : [];
  } catch {
    return [];
  }
}

/** The keys already imported for a provider. */
export function importedKeys(projectRoot: string, provider: string): Set<string> {
  return new Set(readKeys(keyFile(getOmcRoot(projectRoot), provider)));
}

/** Stores the items whose key is new as wiki pages, and records their keys. Items with a known key are counted as unchanged. */
export function storeImported(projectRoot: string, provider: string, items: ImportItem[]): StoreResult {
  const omcRoot = getOmcRoot(projectRoot);
  const file = keyFile(omcRoot, provider);
  const keys = readKeys(file);
  const seen = new Set(keys);
  const now = new Date().toISOString();
  const pages: WikiPage[] = [];
  let unchanged = 0;
  for (const item of items) {
    if (seen.has(item.key)) {
      unchanged++;
      continue;
    }
    seen.add(item.key);
    keys.push(item.key);
    const frontmatter: WikiPageFrontmatter = {
      title: item.title,
      tags: item.tags,
      created: now,
      updated: now,
      sources: [item.source],
      links: [],
      category: 'reference',
      confidence: item.confidence ?? 'medium',
      schemaVersion: 1,
    };
    pages.push({ filename: '', frontmatter, content: item.content.endsWith('\n') ? item.content : `${item.content}\n` });
  }
  if (pages.length > 0) {
    withWikiLock(projectRoot, () => {
      for (const page of pages) {
        writePageUnsafe(projectRoot, { ...page, filename: resolvePageFilename(projectRoot, page.frontmatter.title) });
      }
      updateIndexUnsafe(projectRoot);
    });
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteFileSync(file, `${JSON.stringify({ keys }, null, 2)}\n`);
  }
  return { written: pages.length, unchanged };
}
