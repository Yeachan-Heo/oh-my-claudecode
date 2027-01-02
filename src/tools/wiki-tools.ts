/**
 * Wiki MCP Tools
 *
 * Provides 7 tools for the LLM Wiki knowledge layer:
 * wiki_ingest, wiki_query, wiki_lint, wiki_add, wiki_list, wiki_read, wiki_delete
 */

import { z } from 'zod';
import {
  readPage,
  listPages,
  readAllPages,
  readIndex,
  deletePage,
  appendLog,
  resolvePageFilename,
  resolvePageReference,
  resolveStoredLinks,
} from '../hooks/wiki/index.js';
import { ingestKnowledge } from '../hooks/wiki/ingest.js';
import { guardLine, judgeMemoryWrite, settleWikiWrite } from '../lib/memory-guard/guard.js';
import { maskForStorage } from '../../scripts/lib/tool-output-redact.mjs';
import { memoryGuardEnabled } from '../lib/memory-guard/config.js';
import { memoryRootOf } from '../hooks/project-memory/root.js';
import { wikiIdOf } from '../lib/memory-guard/items.js';
import { memoryEgress } from '../lib/external-policy.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import { queryWiki } from '../hooks/wiki/query.js';
import {
  findMemoryDoc,
  memoryIndexEnabled,
  memoryScopes,
  searchMemoryWiki,
  type MemoryMatchMode,
} from '../hooks/wiki/memory-index.js';
import { lintWiki } from '../hooks/wiki/lint.js';
import { isActivePage, pageFileExists, renderIndex } from '../hooks/wiki/storage.js';
import { pageStaleLines, staleSourceChecker, type SourceCheck } from '../hooks/wiki/wiki-evidence.js';
import {
  runWikiLifecycle,
  type WikiLifecycleInput,
} from '../hooks/wiki/lifecycle.js';
import { historyEnabled, unsafePageFilename } from '../hooks/wiki/history.js';
import { memoryItemIdOf } from '../hooks/memory-utility/record.js';
import {
  formatPageHistory,
  isTimeText,
  listPageVersions,
  pagesAt,
  readPastPage,
  type WikiPastRead,
  notRetainedAt,
  type WikiTimeOptions,
} from '../hooks/wiki/past-time.js';
import type { WikiCategory, WikiIngestResult, WikiPage, WikiRelationInput } from '../hooks/wiki/types.js';
import { basename } from 'node:path';
import { ToolDefinition } from './types.js';
import { resolveWikiRoot } from './wiki-root.js';
import { wikiClaimTools, wikiLintReportTool } from './wiki-claims-tools.js';

const WIKI_CATEGORIES: [string, ...string[]] = [
  'architecture', 'decision', 'pattern', 'debugging',
  'environment', 'session-log', 'reference', 'convention',
];

/** One result row, the same shape for the keyword search and the memory index. */
interface QueryRow {
  filename: string;
  title: string;
  category: string;
  confidence: string;
  tags: string[];
  score: number;
  /** Detail lines under the file line: the snippet, or the preview and citation of the memory index. */
  lines: string[];
}

/** A wiki title holds a credential when the storage masking changes it. A title is a name, so it is refused, not masked. */
function titleHoldsCredential(title: string): boolean {
  return maskForStorage(title) !== title;
}

/** `**Check:**` lines for a page's file sources that changed or are gone; `check` is the checker of the calling tool. */
function checkLines(page: WikiPage, check: SourceCheck): string[] {
  return pageStaleLines(page, check).map(line => `**Check:** ${line}`);
}

/** Check lines of an index hit on a page file. Only a project page (`wiki:<slug>`) has file sources. */
function checkPageFile(root: string, filename: string, check: SourceCheck): string[] {
  const page = readPage(root, filename);
  return page ? checkLines(page, check) : [];
}

/** Lines for the file sources of an ingest: stored without a hash, taken off the page, or kept while their file is not found. */
function sourceLines(result: WikiIngestResult): string {
  const lines: string[] = [];
  if (result.unhashed.length > 0) {
    lines.push(`- File sources not checked (missing, outside the project or not a regular file): ${result.unhashed.join(', ')}`);
  }
  if (result.removed.length > 0) lines.push(`- Removed sources: ${result.removed.join(', ')}`);
  const notFound = result.missing.filter(path => !result.unhashed.includes(path));
  if (notFound.length > 0) lines.push(`- Kept, file not found: ${notFound.join(', ')}`);
  return lines.map(line => `\n${line}`).join('');
}

/** Searched-root suffix for empty/no-match results: basename + corpus size (#3858). */
function searchedSuffix(root: string, pages: number): string {
  return ` (searched ${pages} page${pages === 1 ? '' : 's'} in ${basename(root)}/.omc/wiki)`;
}

/** Time arguments of the history tool surface (OMC_WIKI_HISTORY=1). */
interface WikiTimeArgs extends WikiTimeOptions {
  revision?: number;
}

/** The error text for time arguments, or null when there are none or they are usable. */
function timeArgsError(args: WikiTimeArgs): string | null {
  if (!hasTimeArgs(args)) return null;
  if (!historyEnabled()) return 'Reads at another time need OMC_WIKI_HISTORY=1 when the MCP server starts.';
  if (args.revision !== undefined && (args.knownAsOf !== undefined || args.asOf !== undefined)) {
    return 'revision cannot be combined with knownAsOf or asOf.';
  }
  for (const value of [args.knownAsOf, args.asOf]) {
    if (value !== undefined && !isTimeText(value)) return `Not a date: ${value}`;
  }
  return null;
}

function hasTimeArgs(args: WikiTimeArgs): boolean {
  return args.knownAsOf !== undefined || args.asOf !== undefined || args.revision !== undefined;
}

/** At a time, the pages whose text the history no longer keeps: a search or a list leaves them out, so it names them. */
function notRetainedNote(root: string, args: WikiTimeArgs): string {
  if (!hasTimeArgs(args)) return '';
  const names = notRetainedAt(root, args);
  return names.length === 0 ? '' : `\n\nNot retained at this time, so not searched or listed: ${names.join(', ')}.`;
}

/** Searched-scope suffix for an index search with no hits: the wiki pages that passed the search filter, and the scopes read. */
function indexedSuffix(searched: number): string {
  return ` (searched ${searched} indexed wiki page${searched === 1 ? '' : 's'} in scopes ${memoryScopes().join(', ')})`;
}

// ============================================================================
// wiki_ingest
// ============================================================================

/**
 * Settle the guard decision of a page that is already stored. A failure is reported in the reply, and the page stays written.
 */
async function settleAfterWrite(
  root: string,
  memoryRoot: string,
  filename: string,
  decision: Awaited<ReturnType<typeof judgeMemoryWrite>>,
): Promise<string> {
  try {
    await settleWikiWrite(root, memoryRoot, filename, decision);
    return '';
  } catch (error) {
    return `\nMemory guard: could not settle, ${error instanceof Error ? error.message : String(error)}`;
  }
}

export const wikiIngestTool: ToolDefinition<{
  title: z.ZodString;
  content: z.ZodString;
  tags: z.ZodArray<z.ZodString>;
  category: z.ZodEnum<typeof WIKI_CATEGORIES>;
  sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
  removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
  confidence: z.ZodOptional<z.ZodEnum<['high', 'medium', 'low']>>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_ingest',
  description: 'Process knowledge into wiki pages. Creates new pages or merges into existing ones (append strategy — never replaces). A single ingest can update multiple pages via cross-references.',
  schema: {
    title: z.string().max(200).describe('Page title (used to generate filename slug, max 200 chars)'),
    content: z.string().max(50_000).describe('Markdown content to ingest (max 50KB)'),
    tags: z.array(z.string().max(50)).max(20).describe('Searchable tags (max 20 tags, 50 chars each)'),
    category: z.enum(WIKI_CATEGORIES).describe('Page category'),
    sources: z.array(z.string().max(100)).max(10).optional().describe('Source identifiers (e.g., session IDs). `file:<path from the project root>`, e.g. file:src/a.ts, is checked: a read reports when that file changes or is gone'),
    removeSources: z.array(z.string().max(100)).max(10).optional().describe('Sources to take off this page, as stored (e.g. file:src/gone.ts). Nothing else is removed by an ingest.'),
    confidence: z.enum(['high', 'medium', 'low']).optional().describe('Confidence level (default: medium)'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args: WikiIngestToolArgs) => {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    try {
      if (titleHoldsCredential(args.title)) {
        return {
          content: [{
            type: 'text' as const,
            text: 'Error ingesting into wiki: the title holds a credential, so the page was not written.',
          }],
          isError: true,
        };
      }
      // The tags, sources and aliases go into the page as they are, so each is read by the same rule as the title.
      if ([...args.tags, ...(args.sources ?? []), ...(args.aliases ?? [])].some(titleHoldsCredential)) {
        return {
          content: [{
            type: 'text' as const,
            text: 'Error ingesting into wiki: a tag, a source or an alias holds a credential, so the page was not written.',
          }],
          isError: true,
        };
      }
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{
            type: 'text' as const,
            text: `Error ingesting into wiki: ${resolved.error.message}`,
          }],
          isError: true,
        };
      }
      const root = resolved.root;

      // Counted once per call, and only while the guard is on: memoryRootOf logs a warning for a linked worktree.
      const memoryRoot = memoryGuardEnabled() ? memoryRootOf(args.workingDirectory) : null;
      // The page this ingest updates is not compared with the text that is written into it.
      const decision = memoryRoot === null ? null : await judgeMemoryWrite(root, memoryRoot, {
        kind: 'wiki',
        title: args.title,
        text: maskForStorage(args.content),
        tags: args.tags,
        category: args.category,
        aliases: args.aliases,
        sources: args.sources,
      }, undefined, wikiIdOf(resolvePageFilename(root, args.title)), args.workingDirectory);
      const result = ingestKnowledge(root, {
        title: args.title,
        content: maskForStorage(args.content),
        tags: args.tags,
        category: args.category as WikiCategory,
        sources: args.sources,
        removeSources: args.removeSources,
        confidence: args.confidence as 'high' | 'medium' | 'low' | undefined,
        relations: args.relations,
        aliases: args.aliases,
      });
      const settleNote = memoryRoot === null ? '' : await settleAfterWrite(root, memoryRoot, result.created[0] ?? result.updated[0], decision);

      return {
        content: [{
          type: 'text' as const,
          text: `Wiki ingest complete.\n- Created: ${result.created.join(', ') || 'none'}\n- Updated: ${result.updated.join(', ') || 'none'}\n- Total affected: ${result.totalAffected}${sourceLines(result)}${formatRelationOutcome(result)}${formatWarning(result)}${guardLine(decision)}${settleNote}`,
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error ingesting into wiki: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

/** Arguments of wiki_ingest. `relations` is present only in the graph-mode tool; `aliases` only with OMC_MEMORY_INDEX=1. */
type WikiIngestToolArgs = {
  title: string;
  content: string;
  tags: string[];
  category: string;
  sources?: string[];
  confidence?: 'high' | 'medium' | 'low';
  relations?: WikiRelationInput[];
  aliases?: string[];
  removeSources?: string[];
  workingDirectory?: string;
};

/** Lines for the relations that were rejected or ignored by an ingest. Empty when there is nothing to report. */
function formatRelationOutcome(result: WikiIngestResult): string {
  const lines: string[] = [];
  if (result.notice) lines.push(`- Relations ignored: ${result.notice}`);
  for (const rejected of result.rejectedRelations ?? []) {
    lines.push(`- Rejected relation ${rejected.rel} -> ${rejected.to}: ${rejected.reason}`);
  }
  return lines.map(line => `\n${line}`).join('');
}

/** The warning line of an ingest, e.g. the unreadable lists it replaced. Empty when there is no warning. */
function formatWarning(result: WikiIngestResult): string {
  return result.warning === undefined ? '' : `\n- Warning: ${result.warning}`;
}

const wikiRelationArgSchema = z.object({
  rel: z.string().max(50).describe('Relation name from the SCHEMA.md Relations table'),
  to: z.string().max(200).describe('Target page title or filename'),
  evidence: z.string().max(1000).describe('Quote from the content that states the relation'),
  source: z.string().max(200).optional().describe('Source identifier (default: the first ingest source)'),
  since: z.string().max(50).optional().describe('Start of validity'),
  confidence: z.enum(['high', 'medium', 'low']).optional().describe('Confidence level'),
});

const wikiIngestGraphSchema = {
  ...wikiIngestTool.schema,
  relations: z.array(wikiRelationArgSchema).max(20).optional().describe(
    'Typed relations this content states (graph mode). Recorded only when the wiki SCHEMA.md has a Relations section.',
  ),
};

/**
 * wiki_ingest with the relations argument. Registered only when OMC_WIKI_GRAPH=1;
 * without the switch the argument is not part of the tool surface.
 */
export const wikiIngestGraphTool: ToolDefinition<typeof wikiIngestGraphSchema> = {
  ...wikiIngestTool,
  description: `${wikiIngestTool.description} Graph mode: pass relations with evidence quotes.`,
  schema: wikiIngestGraphSchema,
};

const wikiIngestAliasSchema = {
  aliases: z.array(z.string().max(200)).max(20).optional().describe('Other names of the page; merged into its aliases (default: none)'),
};

const wikiIngestIndexSchema = { ...wikiIngestTool.schema, ...wikiIngestAliasSchema };

/** wiki_ingest with the aliases argument; registered only when OMC_MEMORY_INDEX=1. */
export const wikiIngestIndexTool: ToolDefinition<typeof wikiIngestIndexSchema> = {
  ...wikiIngestTool,
  schema: wikiIngestIndexSchema,
};

const wikiIngestGraphIndexSchema = { ...wikiIngestGraphSchema, ...wikiIngestAliasSchema };

/** wiki_ingest in graph mode with the aliases argument; registered only when OMC_MEMORY_INDEX=1. */
export const wikiIngestGraphIndexTool: ToolDefinition<typeof wikiIngestGraphIndexSchema> = {
  ...wikiIngestGraphTool,
  schema: wikiIngestGraphIndexSchema,
};

// ============================================================================
// wiki_query
// ============================================================================

/** Arguments of wiki_query. `mode` is only in the tool surface when OMC_MEMORY_INDEX=1. */
interface WikiQueryArgs extends WikiTimeOptions {
  includeInactive?: boolean;
  query: string;
  tags?: string[];
  category?: string;
  limit?: number;
  workingDirectory?: string;
  mode?: MemoryMatchMode;
}

export const wikiQueryTool: ToolDefinition<{
  query: z.ZodString;
  tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
  category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
  limit: z.ZodOptional<z.ZodNumber>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_query',
  description: 'Search across all wiki pages by keywords and tags. Returns matching pages with relevance snippets. YOU synthesize answers with citations from the results — the tool returns raw matches only. NO vector embeddings.',
  schema: {
    query: z.string().describe('Search text (matched against title, tags, and content)'),
    tags: z.array(z.string()).optional().describe('Filter by tags (OR match)'),
    category: z.enum(WIKI_CATEGORIES).optional().describe('Filter by category'),
    limit: z.number().int().min(1).max(50).optional().describe('Max results (default: 20)'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args: WikiQueryArgs) => {
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{
            type: 'text' as const,
            text: `Error querying wiki: ${resolved.error.message}`,
          }],
          isError: true,
        };
      }
      const root = resolved.root;
      const timeError = timeArgsError(args);
      if (timeError) {
        return {
          content: [{ type: 'text' as const, text: `Error querying wiki: ${timeError}` }],
          isError: true,
        };
      }
      // With OMC_MEMORY_INDEX=1 the FTS index answers; null means it is unusable and the keyword search runs.
      // The index holds only the current pages, so a read at another time uses the keyword search.
      const search = memoryIndexEnabled() && !hasTimeArgs(args) && !args.includeInactive
        ? await searchMemoryWiki(root, args.query, {
          tags: args.tags,
          category: args.category as WikiCategory | undefined,
          limit: args.limit ?? 20,
          mode: args.mode,
          egress: memoryEgress(args.workingDirectory || process.cwd(), root),
        })
        : null;
      const indexed = search?.matches ?? null;
      const check = staleSourceChecker(root);
      const matches: QueryRow[] = indexed
        ? indexed.map(m => ({
          filename: basename(m.doc.path),
          title: m.doc.title,
          category: m.doc.category ?? '',
          confidence: m.doc.confidence ?? '',
          tags: m.doc.tags,
          score: m.score,
          lines: [
            `**Id:** ${m.doc.id}`,
            `**Preview:** ${m.preview.text}`,
            `**Truncated:** ${m.preview.truncated} | **Full length:** ${m.preview.fullLength}`,
            `**Citation:** ${JSON.stringify(m.citation)}`,
            ...(m.doc.id.startsWith('wiki:') ? checkPageFile(root, basename(m.doc.path), check) : []),
          ],
        }))
        : queryWiki(root, args.query, {
          tags: args.tags,
          category: args.category as WikiCategory | undefined,
          limit: args.limit,
          knownAsOf: args.knownAsOf,
          asOf: args.asOf,
          includeInactive: args.includeInactive,
        }).map(m => ({
          filename: m.page.filename,
          title: m.page.frontmatter.title,
          category: m.page.frontmatter.category,
          confidence: m.page.frontmatter.confidence,
          tags: m.page.frontmatter.tags,
          score: m.score,
          lines: [`**Snippet:** ${m.snippet}`, ...checkLines(m.page, check)],
        }));

      const pausedNote = search?.vectorPaused ? 'vector_paused: true\n\n' : '';
      // A scope that did not answer contributed no hits, so an answer without them must say so, with or without matches.
      const unansweredNote = search?.unanswered?.length
        ? `not searched: ${search.unanswered.map(scope => (scope === 'global' ? 'global library' : 'project index')).join(', ')}\n\n`
        : '';
      if (matches.length === 0) {
        const searched = search ? indexedSuffix(search.searched) : searchedSuffix(root, listPages(root).length);
        return {
          content: [{
            type: 'text' as const,
            text: `${pausedNote}${unansweredNote}No wiki pages match "${args.query}".${searched}${notRetainedNote(root, args)}`,
          }],
        };
      }

      const results = matches.map((m, i) =>
        `### ${i + 1}. ${m.title} (${m.category}, ${m.confidence})\n` +
        `**File:** ${m.filename} | **Tags:** ${m.tags.join(', ')} | **Score:** ${m.score}\n` +
        m.lines.join('\n'),
      );

      return {
        content: [{
          type: 'text' as const,
          text: `## Wiki Query: "${args.query}"\n\n${pausedNote}${unansweredNote}${matches.length} results:\n\n${results.join('\n\n')}${notRetainedNote(root, args)}`,
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error querying wiki: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

const wikiQueryIndexSchema = {
  ...wikiQueryTool.schema,
  mode: z.enum(['any', 'all', 'phrase']).optional().describe(
    'Match mode with the memory index: any term (default), every term, or the exact phrase',
  ),
};

/**
 * wiki_query with the match-mode argument; registered only when OMC_MEMORY_INDEX=1. With
 * OMC_EMBED_URL set, its description says that vector similarity is used too.
 */
export function wikiQueryIndexToolFor(vectors: boolean): ToolDefinition<typeof wikiQueryIndexSchema> {
  return {
    ...wikiQueryTool,
    description: vectors
      ? 'Search across all wiki pages by keywords, tags and, when an embedding endpoint is configured, by vector similarity. Returns matching pages with previews and citations. YOU synthesize answers with citations from the results — the tool returns raw matches only.'
      : wikiQueryTool.description,
    schema: wikiQueryIndexSchema,
  };
}

export const wikiQueryIndexTool = wikiQueryIndexToolFor(false);

// ============================================================================
// wiki_lint
// ============================================================================

export const wikiLintTool: ToolDefinition<{
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_lint',
  description: 'Run health checks on the wiki. Detects orphan pages, stale content, broken cross-references, oversized pages, and structural contradictions.',
  schema: {
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{
            type: 'text' as const,
            text: `Error linting wiki: ${resolved.error.message}`,
          }],
          isError: true,
        };
      }
      const root = resolved.root;
      const report = lintWiki(root);

      if (report.issues.length === 0) {
        return {
          content: [{
            type: 'text' as const,
            text: `Wiki lint: ${report.stats.totalPages} pages, no issues found.`,
          }],
        };
      }

      const issueLines = report.issues.map(i =>
        `- [${i.severity.toUpperCase()}] ${i.type}: ${i.message}`
      );

      return {
        content: [{
          type: 'text' as const,
          text: `## Wiki Lint Report\n\n` +
            `**${report.stats.totalPages} pages**, ${report.issues.length} issues:\n\n` +
            issueLines.join('\n') +
            `\n\n**Summary:** ${report.stats.orphanCount} orphan, ${report.stats.staleCount} stale, ` +
            `${report.stats.brokenRefCount} broken refs, ${report.stats.contradictionCount} contradictions, ` +
            `${report.stats.oversizedCount} oversized`,
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error linting wiki: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

// ============================================================================
// wiki_add
// ============================================================================

export const wikiAddTool: ToolDefinition<{
  title: z.ZodString;
  content: z.ZodString;
  tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
  category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_add',
  description: 'Quick-add a descriptive wiki page. Simpler than wiki_ingest — creates a single page directly. A decision or a "remember this" goes to memory_save when it is available.',
  schema: {
    title: z.string().max(200).describe('Page title (max 200 chars)'),
    content: z.string().max(50_000).describe('Page content in markdown (max 50KB)'),
    tags: z.array(z.string().max(50)).max(20).optional().describe('Tags (default: [])'),
    category: z.enum(WIKI_CATEGORIES).optional().describe('Category (default: reference)'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args: WikiAddArgs) => {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    try {
      if (titleHoldsCredential(args.title)) {
        return {
          content: [{
            type: 'text' as const,
            text: 'Error adding wiki page: the title holds a credential, so the page was not written.',
          }],
          isError: true,
        };
      }
      // The tags and aliases go into the page as they are, so each is read by the same rule as the title.
      if ([...(args.tags ?? []), ...(args.aliases ?? [])].some(titleHoldsCredential)) {
        return {
          content: [{
            type: 'text' as const,
            text: 'Error adding wiki page: a tag or an alias holds a credential, so the page was not written.',
          }],
          isError: true,
        };
      }
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{
            type: 'text' as const,
            text: `Error adding wiki page: ${resolved.error.message}`,
          }],
          isError: true,
        };
      }
      const root = resolved.root;
      const slug = resolvePageFilename(root, args.title);

      // Guard: reject if page already exists — use wiki_ingest to merge
      if (pageFileExists(root, slug)) {
        return {
          content: [{
            type: 'text' as const,
            text: `Page "${slug}" already exists. Use wiki_ingest to merge content into it, or wiki_delete to remove it first.`,
          }],
          isError: true,
        };
      }

      const memoryRoot = memoryGuardEnabled() ? memoryRootOf(args.workingDirectory) : null;
      const decision = memoryRoot === null ? null : await judgeMemoryWrite(root, memoryRoot, {
        kind: 'wiki',
        title: args.title,
        text: maskForStorage(args.content),
        tags: args.tags || [],
        category: args.category || 'reference',
        aliases: args.aliases,
      }, undefined, undefined, args.workingDirectory);
      // Delegate to ingest for consistent page creation
      const result = ingestKnowledge(root, {
        title: args.title,
        content: maskForStorage(args.content),
        tags: args.tags || [],
        category: (args.category || 'reference') as WikiCategory,
        aliases: args.aliases,
      });
      const settleNote = memoryRoot === null ? '' : await settleAfterWrite(root, memoryRoot, result.created[0], decision);

      return {
        content: [{
          type: 'text' as const,
          text: `Wiki page created: ${result.created[0]}\nPath: .omc/wiki/${result.created[0]}${guardLine(decision)}${settleNote}`,
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error adding wiki page: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

// ============================================================================
// wiki_list
// ============================================================================

/** Arguments of wiki_list. The time arguments are in the tool surface only with OMC_WIKI_HISTORY=1. */
interface WikiListArgs extends WikiTimeOptions {
  workingDirectory?: string;
  includeInactive?: boolean;
}

export const wikiListTool: ToolDefinition<{
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_list',
  description: 'List all wiki pages with summaries. Reads the auto-maintained index.',
  schema: {
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args: WikiListArgs) => {
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{
            type: 'text' as const,
            text: `Error listing wiki: ${resolved.error.message}`,
          }],
          isError: true,
        };
      }
      const root = resolved.root;
      const timeError = timeArgsError(args);
      if (timeError) {
        return {
          content: [{ type: 'text' as const, text: `Error listing wiki: ${timeError}` }],
          isError: true,
        };
      }
      if (hasTimeArgs(args) || args.includeInactive) {
        // index.md lists the active pages now. A list at another time, or one with inactive pages, renders them here.
        const asOf = args.knownAsOf ?? new Date().toISOString();
        const pages = hasTimeArgs(args) ? pagesAt(root, args, Boolean(args.includeInactive)) : readAllPages(root);
        const visible = args.includeInactive ? pages : pages.filter(isActivePage);
        const recordText = args.knownAsOf !== undefined ? `as known at ${args.knownAsOf}` : 'as known now';
        const worldText = args.asOf !== undefined ? `, valid at ${args.asOf}` : '';
        const heading = hasTimeArgs(args) ? `Pages ${recordText}${worldText}:\n` : '';
        return {
          content: [{ type: 'text' as const, text: `${heading}${renderIndex(visible, asOf)}${notRetainedNote(root, args)}` }],
        };
      }
      const index = readIndex(root);

      if (!index) {
        const pages = listPages(root);
        if (pages.length === 0) {
          return {
            content: [{
              type: 'text' as const,
              text: `Wiki is empty.${searchedSuffix(root, 0)} Use wiki_add or wiki_ingest to create pages.`,
            }],
          };
        }
        return {
          content: [{
            type: 'text' as const,
            text: `Wiki has ${pages.length} pages but no index. Pages:\n${pages.map(p => `- ${p}`).join('\n')}`,
          }],
        };
      }

      return {
        content: [{
          type: 'text' as const,
          text: index,
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error listing wiki: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

/** The name a page reference is reported by in a not-found answer: the reference, with `.md` added when it has none. */
function reportedPageName(page: string): string {
  return page.endsWith('.md') ? page : `${page}.md`;
}

/** Arguments of wiki_add. `aliases` is only in the tool surface when OMC_MEMORY_INDEX=1. */
interface WikiAddArgs {
  title: string;
  content: string;
  tags?: string[];
  category?: string;
  workingDirectory?: string;
  aliases?: string[];
}

const wikiAddIndexSchema = {
  ...wikiAddTool.schema,
  aliases: z.array(z.string().max(200)).max(20).optional().describe('Other names of the page (default: none)'),
};

/** wiki_add with the aliases argument; registered only when OMC_MEMORY_INDEX=1. */
export const wikiAddIndexTool: ToolDefinition<typeof wikiAddIndexSchema> = {
  ...wikiAddTool,
  schema: wikiAddIndexSchema,
};

// ============================================================================
// wiki_read
// ============================================================================

/** A page as wiki_read shows it: a header with the metadata, then the content. */
/** With the history switch on, a withdrawn page gives its state and no text. A superseded page names its successor whatever the switch says. */
function formatPageText(root: string, page: WikiPage): string {
  const fm = page.frontmatter;
  const lifecycle = fm.lifecycle;
  if (lifecycle === 'withdrawn' && historyEnabled()) {
    return `## ${fm.title}\n**Lifecycle:** withdrawn | **Updated:** ${fm.updated}\n\nThe page is withdrawn and not served. Read an earlier version with knownAsOf.`;
  }
  const links = resolveStoredLinks(page, linked => readPage(root, linked));
  const header = [
    `## ${fm.title}`,
    lifecycle === 'superseded' ? `**Lifecycle:** superseded${fm.superseded_by ? ` by ${fm.superseded_by}` : ''}` : '',
    `**Category:** ${fm.category} | **Confidence:** ${fm.confidence} | **Updated:** ${fm.updated}`,
    `**Tags:** ${fm.tags.join(', ')}`,
    links.length > 0 ? `**Links:** ${links.join(', ')}` : '',
    fm.sources.length > 0 ? `**Sources:** ${fm.sources.join(', ')}` : '',
    '',
  ].filter(Boolean).join('\n');
  return `${header}\n${page.content}`;
}

/** Arguments of wiki_read. The time arguments are in the tool surface only with OMC_WIKI_HISTORY=1. */
interface WikiReadArgs extends WikiTimeArgs {
  page: string;
  workingDirectory?: string;
}

/** The verdict, coverage and, for a value verdict, the page as it stood at that time. */
function formatPastRead(root: string, filename: string, read: WikiPastRead): string {
  const gaps = read.coverage.gaps.map(gap => gap.reason);
  const header = [
    `**Verdict:** ${read.verdict}${read.revision === null ? '' : ` | **Revision:** ${read.revision}`}`,
    `**Coverage:** ${read.coverage.complete ? 'complete' : `incomplete (${gaps.join(', ')})`}`,
    read.coverage.summary,
  ].join('\n');
  return read.page ? `${header}\n\n${formatPageText(root, read.page)}` : `${header}\n\nPage: ${filename}`;
}

export const wikiReadTool: ToolDefinition<{
  page: z.ZodString;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_read',
  description: 'Read a specific wiki page by filename (without .md extension is OK).',
  schema: {
    page: z.string().describe('Page filename or slug (e.g., "auth-architecture" or "auth-architecture.md")'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args: WikiReadArgs) => {
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{
            type: 'text' as const,
            text: `Error reading wiki page: ${resolved.error.message}`,
          }],
          isError: true,
        };
      }
      const root = resolved.root;
      const filename = resolvePageReference(root, args.page, hasTimeArgs(args));
      const timeError = timeArgsError(args);
      if (timeError) {
        return {
          content: [{ type: 'text' as const, text: `Error reading wiki page: ${timeError}` }],
          isError: true,
        };
      }
      if (hasTimeArgs(args)) {
        const read = readPastPage(root, filename, args);
        if (!read) {
          return {
            content: [{ type: 'text' as const, text: `Wiki page not found: ${reportedPageName(args.page)}` }],
            isError: true,
          };
        }
        return { content: [{ type: 'text' as const, text: formatPastRead(root, filename, read) }] };
      }
      const page = readPage(root, filename);

      if (!page) {
        return {
          content: [{
            type: 'text' as const,
            text: `Wiki page not found: ${reportedPageName(args.page)}`,
          }],
          isError: true,
        };
      }

      return {
        content: [{
          type: 'text' as const,
          text: [formatPageText(root, page), ...checkLines(page, staleSourceChecker(root))].join('\n'),
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error reading wiki page: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

const wikiReadIndexSchema = {
  page: z.string().optional().describe('Page filename or slug (e.g., "auth-architecture" or "auth-architecture.md")'),
  id: z.string().max(200).optional().describe(
    'Id from wiki_query (its **Id:** line): wiki:<slug> or global:<slug>. Or note:<timestamp>, directive:<timestamp> or notepad:main, as omc memory search lists them. Or a ref that recall_search prints: project:<slug> (same as wiki:<slug>) or library:<slug> (same as global:<slug>).',
  ),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

/**
 * wiki_read with the id argument; registered only when OMC_MEMORY_INDEX=1. A `page` is read as wiki_read
 * reads it; an `id` reads any memory item, and its wiki page is read the same way.
 */
export const wikiReadIndexTool: ToolDefinition<typeof wikiReadIndexSchema> = {
  ...wikiReadTool,
  description: 'Read a wiki page by filename or slug, or any memory item by id (wiki:<slug> or project:<slug>, global:<slug> or library:<slug>, note:<timestamp>, directive:<timestamp>, notepad:main).',
  schema: wikiReadIndexSchema,
  handler: async (args: { page?: string; id?: string; workingDirectory?: string } & WikiTimeArgs) => {
    if (args.id === undefined) {
      if (args.page === undefined) {
        return {
          content: [{ type: 'text' as const, text: 'Give a page or an id.' }],
          isError: true,
        };
      }
      return wikiReadTool.handler({ ...args, page: args.page });
    }
    const id = memoryItemIdOf(args.id);
    if (id.startsWith('wiki:')) {
      return wikiReadTool.handler({ ...args, page: id.slice('wiki:'.length) });
    }
    if (hasTimeArgs(args)) {
      return {
        content: [{
          type: 'text' as const,
          text: 'Error reading memory item: time arguments (knownAsOf, asOf, revision) work only with a wiki: id.',
        }],
        isError: true,
      };
    }
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{
            type: 'text' as const,
            text: `Error reading memory item: ${resolved.error.message}`,
          }],
          isError: true,
        };
      }
      const doc = await findMemoryDoc(resolved.root, id);
      if (!doc) {
        return {
          content: [{ type: 'text' as const, text: `Memory item not found: ${args.id}` }],
          isError: true,
        };
      }
      const updated = new Date(doc.updatedAt);
      return {
        content: [{
          type: 'text' as const,
          text: `## ${doc.title}\n**Kind:** ${doc.kind} | **Origin:** ${doc.origin} | **Updated:** ${Number.isNaN(updated.getTime()) ? 'unknown' : updated.toISOString()}\n\n${doc.content}`,
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error reading memory item: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

// ============================================================================
// wiki_lookup
// ============================================================================

/** Registered only when OMC_MEMORY_INDEX=1: exact name lookup, without the search index. */
export const wikiLookupTool: ToolDefinition<{
  name: z.ZodString;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_lookup',
  description: 'Find a wiki page by its exact slug, title or alias. Titles and aliases match without regard to case. Returns the page when exactly one matches.',
  schema: {
    name: z.string().max(200).describe('Exact slug, title or alias of the page'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{
            type: 'text' as const,
            text: `Error looking up wiki page: ${resolved.error.message}`,
          }],
          isError: true,
        };
      }
      const root = resolved.root;
      const wanted = args.name.trim().toLowerCase();
      const wantedSlug = wanted.replace(/\.md$/, '');
      const matches = readAllPages(root).filter(page => {
        const fm = page.frontmatter;
        return page.filename.replace(/\.md$/, '').toLowerCase() === wantedSlug
          || fm.title.toLowerCase() === wanted
          || (fm.aliases ?? []).some(alias => alias.toLowerCase() === wanted);
      });
      // An active page answers the name; an inactive one answers only when no active page does.
      const active = matches.filter(isActivePage);
      const found = active.length > 0 ? active : matches;

      if (found.length === 0) {
        return {
          content: [{
            type: 'text' as const,
            text: `No wiki page matches "${args.name}".`,
          }],
        };
      }
      if (found.length > 1) {
        return {
          content: [{
            type: 'text' as const,
            text: `${found.length} wiki pages match "${args.name}": ${found.map(page => page.filename).join(', ')}. Use the slug to pick one.`,
          }],
        };
      }
      return {
        content: [{
          type: 'text' as const,
          text: [formatPageText(root, found[0]), ...checkLines(found[0], staleSourceChecker(root))].join('\n'),
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error looking up wiki page: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

// ============================================================================
// wiki_delete
// ============================================================================

export const wikiDeleteTool: ToolDefinition<{
  page: z.ZodString;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_delete',
  description: 'Delete a wiki page by filename.',
  schema: {
    page: z.string().describe('Page filename or slug to delete'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{
            type: 'text' as const,
            text: `Error deleting wiki page: ${resolved.error.message}`,
          }],
          isError: true,
        };
      }
      const root = resolved.root;
      const filename = resolvePageReference(root, args.page);
      const deleted = deletePage(root, filename);

      if (!deleted) {
        return {
          content: [{
            type: 'text' as const,
            text: `Wiki page not found: ${reportedPageName(args.page)}`,
          }],
          isError: true,
        };
      }

      appendLog(root, {
        timestamp: new Date().toISOString(),
        operation: 'delete',
        pagesAffected: [filename],
        summary: `Deleted page "${filename}"`,
      });

      return {
        content: [{
          type: 'text' as const,
          text: `Deleted wiki page: ${filename}`,
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error deleting wiki page: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

// ============================================================================
// Export all wiki tools
// ============================================================================

/** Time arguments of wiki_read, wiki_query and wiki_list; in the tool surface only with OMC_WIKI_HISTORY=1. */
const wikiTimeSchema = {
  knownAsOf: z.string().max(40).optional().describe('Record time (ISO): read what was recorded at or before this instant'),
  asOf: z.string().max(40).optional().describe('World time (ISO): whether the version selected by knownAsOf (or the current one) holds then, by its valid_from and valid_until'),
};

/** wiki_history: the stored versions of a page. Registered only with OMC_WIKI_HISTORY=1. */
export const wikiHistoryTool: ToolDefinition<{
  page: z.ZodString;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_history',
  description: 'List the stored versions of a wiki page: revision, when it was recorded and when the next write replaced it, the operation and request id of that write, and the sha256.',
  schema: {
    page: z.string().describe('Page filename or slug (e.g., "auth-architecture" or "auth-architecture.md")'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    try {
      if (!historyEnabled()) {
        return {
          content: [{ type: 'text' as const, text: 'Error reading wiki history: needs OMC_WIKI_HISTORY=1 when the MCP server starts.' }],
          isError: true,
        };
      }
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{ type: 'text' as const, text: `Error reading wiki history: ${resolved.error.message}` }],
          isError: true,
        };
      }
      // A name with a path part is refused before it is resolved: resolution turns a title into a safe name, so
      // "../../../x" would read x.md.
      if (unsafePageFilename(args.page)) {
        return { content: [{ type: 'text' as const, text: `Wiki page not found: ${args.page}` }], isError: true };
      }
      const filename = resolvePageReference(resolved.root, args.page, true);
      const versions = listPageVersions(resolved.root, filename);
      if (versions.length === 0) {
        return {
          content: [{ type: 'text' as const, text: `Wiki page not found: ${filename}` }],
          isError: true,
        };
      }
      return { content: [{ type: 'text' as const, text: formatPageHistory(filename, versions) }] };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error reading wiki history: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

/** Arguments of wiki_lifecycle as the tool receives them. */
interface WikiLifecycleArgs {
  action: 'correct' | 'withdraw' | 'supersede' | 'merge' | 'undo';
  page?: string;
  title?: string;
  content?: string;
  tags?: string[];
  category?: string;
  replaces?: string[];
  other?: string;
  target?: string;
  expectedRevision?: number;
  requestId: string;
  reason: string;
  workingDirectory?: string;
}

/** The lifecycle request for the arguments of one action; a missing argument is an error. */
function lifecycleInput(args: WikiLifecycleArgs): WikiLifecycleInput {
  const need = (value: string | undefined, name: string): string => {
    if (value === undefined || value === '') throw new Error(`${args.action} needs ${name}`);
    return value;
  };
  const expected = (): number => {
    if (args.expectedRevision === undefined) throw new Error(`${args.action} needs expectedRevision`);
    return args.expectedRevision;
  };
  // The reason is kept in the receipt and the log, so it is masked as the text of a page is.
  const base = { requestId: args.requestId, reason: maskForStorage(args.reason) };
  switch (args.action) {
    case 'correct': {
      // The title and the tags are names, read by the same rule as wiki_add and wiki_ingest: refused, not masked.
      const title = need(args.title, 'title');
      if (titleHoldsCredential(title) || (args.tags ?? []).some(titleHoldsCredential)) {
        throw new Error('correct: the title or a tag holds a credential, so the page was not written.');
      }
      return {
        ...base,
        action: 'correct',
        page: need(args.page, 'page'),
        title,
        content: maskForStorage(need(args.content, 'content')),
        tags: args.tags,
        category: args.category as WikiCategory | undefined,
        expectedRevision: expected(),
      };
    }
    case 'withdraw':
      return { ...base, action: 'withdraw', page: need(args.page, 'page'), expectedRevision: expected() };
    case 'supersede':
      return { ...base, action: 'supersede', page: need(args.page, 'page'), replaces: args.replaces ?? [], expectedRevision: expected() };
    case 'merge':
      return { ...base, action: 'merge', page: need(args.page, 'page'), other: need(args.other, 'other'), expectedRevision: expected() };
    case 'undo':
      return { ...base, action: 'undo', target: need(args.target, 'target') };
  }
}

/** wiki_lifecycle: correct, withdraw, supersede, merge or undo a page. Registered only with OMC_WIKI_HISTORY=1. */
export const wikiLifecycleTool: ToolDefinition<{
  action: z.ZodEnum<['correct', 'withdraw', 'supersede', 'merge', 'undo']>;
  page: z.ZodOptional<z.ZodString>;
  title: z.ZodOptional<z.ZodString>;
  content: z.ZodOptional<z.ZodString>;
  tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
  category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
  replaces: z.ZodOptional<z.ZodArray<z.ZodString>>;
  other: z.ZodOptional<z.ZodString>;
  target: z.ZodOptional<z.ZodString>;
  expectedRevision: z.ZodOptional<z.ZodNumber>;
  requestId: z.ZodString;
  reason: z.ZodString;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_lifecycle',
  description: 'Change a wiki page without losing its history. correct replaces a page with a new one (title, content) and marks the old one superseded. withdraw stops serving a page. supersede makes one page replace up to 25 others. merge archives the page named by other into page and points its links at page. undo reverts an operation given by target. expectedRevision must match the page revision, or nothing is written. Repeating a requestId returns the same receipt.',
  schema: {
    action: z.enum(['correct', 'withdraw', 'supersede', 'merge', 'undo']).describe('Operation to run'),
    page: z.string().optional().describe('Page filename or slug the operation acts on'),
    title: z.string().max(200).optional().describe('correct: title of the replacement page'),
    content: z.string().max(50_000).optional().describe('correct: content of the replacement page'),
    tags: z.array(z.string().max(50)).max(20).optional().describe('correct: tags of the replacement (default: the old page tags)'),
    category: z.enum(WIKI_CATEGORIES).optional().describe('correct: category of the replacement (default: the old page category)'),
    replaces: z.array(z.string().max(200)).max(25).optional().describe('supersede: the pages this page replaces (1 to 25)'),
    other: z.string().max(200).optional().describe('merge: the page archived into page'),
    target: z.string().max(128).optional().describe('undo: requestId of the operation to revert'),
    expectedRevision: z.number().int().min(1).optional().describe('Revision the page must have now (correct, withdraw, supersede, merge)'),
    requestId: z.string().max(128).describe('Unique id of this request; a repeat returns the same receipt'),
    reason: z.string().max(500).describe('Why the change is made; kept in the receipt and the log'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args: WikiLifecycleArgs) => {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    try {
      if (!historyEnabled()) {
        return {
          content: [{ type: 'text' as const, text: 'Error running wiki lifecycle: needs OMC_WIKI_HISTORY=1 when the MCP server starts.' }],
          isError: true,
        };
      }
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{ type: 'text' as const, text: `Error running wiki lifecycle: ${resolved.error.message}` }],
          isError: true,
        };
      }
      const receipt = runWikiLifecycle(resolved.root, lifecycleInput(args));
      return { content: [{ type: 'text' as const, text: JSON.stringify(receipt, null, 2) }] };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error running wiki lifecycle: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

export const wikiTools = [
  wikiIngestTool,
  wikiQueryTool,
  wikiLintTool,
  wikiAddTool,
  wikiListTool,
  wikiReadTool,
  wikiDeleteTool,
];

/**
 * The wiki tools for a server. wiki_ingest takes relations only in graph mode.
 * With the memory index (OMC_MEMORY_INDEX=1) wiki_query takes a match mode, wiki_add and wiki_ingest take
 * aliases, and wiki_lookup is added.
 */
export function wikiToolsFor(graphMode: boolean, memoryIndex = false, vectors = false, history = false, claims = false) {
  const base = graphMode
    ? [wikiIngestGraphTool, ...wikiTools.filter(tool => tool !== wikiIngestTool)]
    : wikiTools;
  const surface = memoryIndex
    ? [
      ...base.map(tool => {
        if (tool === wikiIngestTool) return wikiIngestIndexTool;
        if (tool === wikiIngestGraphTool) return wikiIngestGraphIndexTool;
        if (tool === wikiQueryTool) return wikiQueryIndexToolFor(vectors);
        if (tool === wikiAddTool) return wikiAddIndexTool;
        if (tool === wikiReadTool) return wikiReadIndexTool;
        return tool;
      }),
      wikiLookupTool,
    ]
    : base;
  const tools = !history ? surface : [
    ...surface.map(tool => {
      if (tool.name === 'wiki_read') {
        return {
          ...tool,
          schema: {
            ...tool.schema,
            ...wikiTimeSchema,
            revision: z.number().int().min(1).optional().describe('Revision number of the page; not combined with the two times'),
          },
        };
      }
      if (tool.name === 'wiki_query' || tool.name === 'wiki_list') {
        return {
          ...tool,
          schema: {
            ...tool.schema,
            ...wikiTimeSchema,
            includeInactive: z.boolean().optional().describe('Include superseded and withdrawn pages (default: active pages only)'),
          },
        };
      }
      return tool;
    }),
    wikiHistoryTool,
    wikiLifecycleTool,
  ];
  return claims
    ? [...tools.map(tool => (tool.name === 'wiki_lint' ? wikiLintReportTool : tool)), ...wikiClaimTools]
    : tools;
}
