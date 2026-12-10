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
  writePageUnsafe,
  updateIndexUnsafe,
  appendLogUnsafe,
  resolvePageFilename,
} from './storage.js';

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

    if (existing) {
      // Merge into existing page
      const merged = mergePage(existing, input, links, now);
      writePageUnsafe(root, merged);
      result.updated.push(slug);
    } else {
      // Create new page
      const page = createPage(slug, input, links, now);
      writePageUnsafe(root, page);
      result.created.push(slug);
    }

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

/** Create a new wiki page from ingest input. */
function createPage(slug: string, input: WikiIngestInput, links: string[], now: string): WikiPage {
  const frontmatter: WikiPageFrontmatter = {
    title: input.title,
    tags: [...new Set(input.tags)],
    created: now,
    updated: now,
    sources: input.sources || [],
    links,
    category: input.category,
    confidence: input.confidence || 'medium',
    schemaVersion: WIKI_SCHEMA_VERSION,
  };

  return {
    filename: slug,
    frontmatter,
    content: `\n# ${input.title}\n\n${input.content}\n`,
  };
}

/**
 * Merge new content into an existing page (append strategy).
 * - Tags: union of existing + new
 * - Sources: append new sources
 * - Confidence: keep higher level
 * - Content: append as new timestamped section
 */
function mergePage(existing: WikiPage, input: WikiIngestInput, links: string[], now: string): WikiPage {
  const mergedTags = [...new Set([...existing.frontmatter.tags, ...input.tags])];
  const mergedSources = [...new Set([...existing.frontmatter.sources, ...(input.sources || [])])];
  const mergedLinks = [...new Set([...existing.frontmatter.links, ...links])];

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
    },
    content: appendedContent,
  };
}

/** Extract [[wiki-link]] references from content. */
function extractWikiLinks(root: string, content: string): string[] {
  const matches = content.match(/\[\[([^\]]+)\]\]/g);
  if (!matches) return [];
  return [...new Set(matches.map(m => {
    const name = m.slice(2, -2).trim();
    return resolvePageFilename(root, name);
  }))];
}
