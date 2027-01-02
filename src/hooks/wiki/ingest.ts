/**
 * Wiki Ingest
 *
 * Processes knowledge into wiki pages. A single ingest can create a new page
 * or merge into an existing one (append strategy — never replaces content).
 */

import {
  type WikiIngestInput,
  type WikiIngestResult,
  type WikiPage,
  type WikiPageFrontmatter,
  WIKI_SCHEMA_VERSION,
} from './types.js';
import {
  withWikiLock,
  readPage,
  pageFileExists,
  isActivePage,
  writePageUnsafe,
  updateIndexUnsafe,
  appendLogUnsafe,
  resolvePageFilename,
  extractWikiLinkNames,
  rawLinesOf,
} from './storage.js';
import { addRelations, checkRelations, readGraphSchema, unreadableRelationsReason } from './relations.js';
import { mergeStoredSources, recordFileSources, unhashedFilePaths } from './wiki-evidence.js';

/**
 * Ingest knowledge into the wiki.
 *
 * If the title already has a page, merges content (append strategy):
 * - Frontmatter: union tags, append sources, update timestamp, keep higher confidence
 * - Content: append new content as a timestamped section (never replace)
 *
 * @param root - Project root directory
 * @param input - Knowledge to ingest
 * @returns Result with created/updated page lists
 */
export function ingestKnowledge(root: string, input: WikiIngestInput): WikiIngestResult {
  const now = new Date().toISOString();
  const result: WikiIngestResult = { created: [], updated: [], totalAffected: 0, unhashed: [], removed: [], missing: [] };

  withWikiLock(root, () => {
    const slug = resolvePageFilename(root, input.title);
    const links = extractWikiLinks(root, input.content);
    const existing = readPage(root, slug);
    if (existing && !isActivePage(existing)) {
      throw new Error(`${slug} is ${existing.frontmatter.lifecycle ?? 'of an unknown lifecycle'}, not active; ingest refused`);
    }
    // A page file whose frontmatter does not parse reads as null: creating a page over it would replace the user's text.
    if (!existing && pageFileExists(root, slug)) {
      throw new Error(`${slug} exists but its frontmatter is not valid; fix it by hand`);
    }

    const recorded = recordFileSources(root, input.sources ?? []);
    // Merge into an existing page, or create a new one. Only a merge takes sources off a page (removeSources).
    const merged = existing ? mergeStoredSources(root, existing.frontmatter.sources, recorded.sources, input.removeSources ?? []) : null;
    if (merged) {
      result.removed = merged.removed;
      result.missing = merged.missing;
    }
    // Only a file source of this ingest that is stored without a hash is reported; a stored hash survives a missing file.
    result.unhashed = unhashedFilePaths(merged?.sources ?? recorded.sources).filter(path => recorded.unhashed.includes(path));
    const page = existing
      ? mergePage(existing, input, links, now, merged?.sources ?? recorded.sources)
      : createPage(slug, input, links, now, recorded.sources);
    recordRelations(root, page, input, result);
    if (existing) noticeReplacedLists(existing, page, result);
    writePageUnsafe(root, page, { op: 'ingest' });
    if (existing) result.updated.push(slug);
    else result.created.push(slug);

    updateIndexUnsafe(root);

    appendLogUnsafe(root, {
      timestamp: now,
      operation: 'ingest',
      pagesAffected: [...result.created, ...result.updated],
      summary: existing
        ? `Updated "${input.title}" with new content`
        : `Created new page "${input.title}"`,
    });
  });

  result.totalAffected = result.created.length + result.updated.length;
  return result;
}

/**
 * Validate the relations of an ingest and record the accepted ones on the page.
 * Relations are ignored with a notice when graph mode is off.
 */
function recordRelations(root: string, page: WikiPage, input: WikiIngestInput, result: WikiIngestResult): void {
  if (!input.relations || input.relations.length === 0) return;
  const schema = readGraphSchema(root);
  if (!schema) {
    result.notice = 'graph mode off';
    return;
  }
  const unreadable = unreadableRelationsReason(page);
  if (unreadable) {
    result.rejectedRelations = [
      ...(result.rejectedRelations ?? []),
      ...input.relations.map(relation => ({ rel: relation.rel, to: relation.to, reason: unreadable })),
    ];
    return;
  }
  const { accepted, rejected } = checkRelations(root, schema, page, input.relations, input.sources?.[0]);
  page.frontmatter.relations = addRelations(page.frontmatter.relations ?? [], accepted);
  result.rejectedRelations = [...(result.rejectedRelations ?? []), ...rejected];
}

/** Create a new wiki page from ingest input. */
function createPage(slug: string, input: WikiIngestInput, links: string[], now: string, sources: string[]): WikiPage {
  const aliases = normalizeAliases(input.aliases ?? []);
  const frontmatter: WikiPageFrontmatter = {
    title: input.title,
    tags: [...new Set(input.tags)],
    created: now,
    updated: now,
    sources,
    links,
    category: input.category,
    confidence: input.confidence || 'medium',
    schemaVersion: WIKI_SCHEMA_VERSION,
    ...(aliases.length > 0 ? { aliases } : {}),
  };

  return {
    filename: slug,
    frontmatter,
    content: `\n# ${input.title}\n\n${input.content}\n`,
  };
}

/** Aliases trimmed, without blanks and without case-insensitive repeats; the first spelling is kept. */
function normalizeAliases(aliases: readonly string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of aliases) {
    const alias = raw.trim();
    const key = alias.toLowerCase();
    if (alias === '' || seen.has(key)) continue;
    seen.add(key);
    kept.push(alias);
  }
  return kept;
}

/**
 * Merge new content into an existing page (append strategy).
 * - Tags: union of existing + new
 * - Sources: append new sources
 * - Confidence: keep higher level
 * - Content: append as new timestamped section
 */
function mergePage(existing: WikiPage, input: WikiIngestInput, links: string[], now: string, sources: string[]): WikiPage {
  const mergedTags = keepOwnWhenEmpty([...new Set([...existing.frontmatter.tags, ...input.tags])], existing.frontmatter.tags);
  const mergedLinks = keepOwnWhenEmpty([...new Set([...existing.frontmatter.links, ...links])], existing.frontmatter.links);
  const mergedAliases = normalizeAliases([...(existing.frontmatter.aliases ?? []), ...(input.aliases ?? [])]);

  const confidenceRank = { high: 3, medium: 2, low: 1 };
  const existingRank = confidenceRank[existing.frontmatter.confidence] || 2;
  const newRank = confidenceRank[input.confidence || 'medium'] || 2;
  const mergedConfidence = newRank >= existingRank
    ? (input.confidence || 'medium')
    : existing.frontmatter.confidence;

  const appendedContent = existing.content.trimEnd() +
    `\n\n---\n\n## Update (${now})\n\n${input.content}\n`;

  return {
    filename: existing.filename,
    frontmatter: {
      ...existing.frontmatter,
      tags: mergedTags,
      updated: now,
      sources: keepOwnWhenEmpty(sources, existing.frontmatter.sources),
      links: mergedLinks,
      confidence: mergedConfidence,
      ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
    },
    content: appendedContent,
  };
}

/**
 * The merged list, or the page's own array when both are empty. An unreadable list is an empty array that the page keeps
 * its raw lines under, and only the same array lets those lines through the next write.
 */
function keepOwnWhenEmpty(merged: string[], own: string[]): string[] {
  return merged.length === 0 && own.length === 0 ? own : merged;
}

/** The list fields of a page that an ingest may set, so an unreadable line of one of them is replaced. */
const REPLACEABLE_LIST_KEYS = ['tags', 'sources', 'links', 'aliases'] as const;

/**
 * Sets the result's warning when the merge replaces an unreadable list with readable items. The raw lines of such a list are
 * not kept in the page after the write, so the warning lists them, as JSON so that each line stays on one line.
 */
function noticeReplacedLists(existing: WikiPage, merged: WikiPage, result: WikiIngestResult): void {
  const extra = existing.frontmatter.extra ?? [];
  const replaced = REPLACEABLE_LIST_KEYS.filter(key =>
    extra.some(line => new RegExp(`^${key}\\s*:`).test(line)) && (merged.frontmatter[key]?.length ?? 0) > 0);
  if (replaced.length === 0) return;
  const removed = replaced.flatMap(key => rawLinesOf(extra, key));
  result.warning = `unreadable ${replaced.join(', ')} replaced by this ingest; the raw lines below are no longer in the page: ${JSON.stringify(removed)}`;
}

/** Get the filenames of the [[wiki-link]] references in content. */
function extractWikiLinks(root: string, content: string): string[] {
  return [...new Set(extractWikiLinkNames(content).map(name => resolvePageFilename(root, name)))];
}
