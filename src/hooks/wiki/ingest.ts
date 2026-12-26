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
} from './storage.js';
import { addRelations, checkRelations, readGraphSchema } from './relations.js';
import { hashedFilePath, recordFileSources } from './wiki-evidence.js';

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
  const result: WikiIngestResult = { created: [], updated: [], totalAffected: 0 };

  withWikiLock(root, () => {
    const slug = resolvePageFilename(root, input.title);
    const links = extractWikiLinks(root, input.content);
    const existing = readPage(root, slug);
    if (existing && !isActivePage(existing)) {
      throw new Error(`${slug} is ${existing.frontmatter.lifecycle}, not active; ingest refused`);
    }
    // A file that does not parse is not a missing page: writing over it would lose its text.
    if (!existing && pageFileExists(root, slug)) {
      throw new Error(`${slug} exists but its frontmatter is not valid; ingest refused, fix the file by hand`);
    }

    const sources = recordFileSources(root, input.sources ?? []);
    // Merge into an existing page, or create a new one
    const page = existing
      ? mergePage(existing, input, links, now, sources)
      : createPage(slug, input, links, now, sources);
    recordRelations(root, page, input, result);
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
  // A relations line that is not valid JSON is kept as raw text. Writing the new list next to it would leave two
  // relations lines, and the next read would take the broken one, so the accepted relations would be lost.
  if (page.frontmatter.extra?.some(line => /^relations\s*:/.test(line))) {
    const reason = 'relations line in page is not valid JSON; fix it by hand';
    result.rejectedRelations = [
      ...(result.rejectedRelations ?? []),
      ...input.relations.map(relation => ({ rel: relation.rel, to: relation.to, reason })),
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
  const mergedTags = [...new Set([...existing.frontmatter.tags, ...input.tags])];
  const mergedSources = mergeSources(existing.frontmatter.sources, sources);
  const mergedLinks = [...new Set([...existing.frontmatter.links, ...links])];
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
      sources: mergedSources,
      links: mergedLinks,
      confidence: mergedConfidence,
      ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
    },
    content: appendedContent,
  };
}

/**
 * The existing sources, minus the file hashes that the new sources replace, then the new sources once each.
 * A file source without a hash does not replace the stored hash of the same file.
 */
function mergeSources(existing: readonly string[], incoming: readonly string[]): string[] {
  const rehashed = new Set(incoming.map(hashedFilePath).filter((path): path is string => path !== undefined));
  const kept = existing.filter(source => {
    const path = hashedFilePath(source);
    return path === undefined || !rehashed.has(path);
  });
  return [...new Set([...kept, ...incoming])];
}

/** Get the filenames of the [[wiki-link]] references in content. */
function extractWikiLinks(root: string, content: string): string[] {
  return [...new Set(extractWikiLinkNames(content).map(name => resolvePageFilename(root, name)))];
}
