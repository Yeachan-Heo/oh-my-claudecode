/**
 * Wiki MCP Tools
 *
 * Provides 7 tools for the LLM Wiki knowledge layer:
 * wiki_ingest, wiki_query, wiki_lint, wiki_add, wiki_list, wiki_read, wiki_delete
 */

import { z } from 'zod';
import {
  resolveWorkingDirectoryOrLinkedWorktree,
  ForeignWorkingDirectoryError,
  getCanonicalWorkingDirectoryRoots,
  type WorkingDirectoryResolution,
} from '../lib/worktree-paths.js';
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
import { queryWiki } from '../hooks/wiki/query.js';
import {
  findMemoryDoc,
  memoryIndexEnabled,
  memoryScopes,
  openMemoryIndex,
  searchMemoryWiki,
  type MemoryMatchMode,
} from '../hooks/wiki/memory-index.js';
import { lintWiki } from '../hooks/wiki/lint.js';
import type { WikiCategory, WikiIngestResult, WikiRelationInput, WikiPage } from '../hooks/wiki/types.js';
import { basename } from 'node:path';
import { ToolDefinition } from './types.js';

const WIKI_CATEGORIES: [string, ...string[]] = [
  'architecture', 'decision', 'pattern', 'debugging',
  'environment', 'session-log', 'reference', 'convention',
];

/**
 * Resolve the wiki root for a tool call, rejecting foreign-repository
 * workingDirectory values visibly (#3858). The rejection reaches the MCP
 * caller as isError. Canonical provided/trusted roots stay internal; the
 * error message uses the caller-supplied label and a basename-only trusted
 * root so host paths the caller did not supply are not disclosed.
 */
export function resolveWikiRoot(
  workingDirectory: string | undefined,
): { ok: true; root: string } | { ok: false; error: ForeignWorkingDirectoryError } {
  const resolution: WorkingDirectoryResolution = resolveWorkingDirectoryOrLinkedWorktree(workingDirectory);
  if (resolution.status === 'foreign_repository') {
    const roots = getCanonicalWorkingDirectoryRoots(resolution);
    return {
      ok: false,
      error: new ForeignWorkingDirectoryError(
        roots.providedRoot,
        roots.trustedRoot,
        resolution.callerLabel,
      ),
    };
  }
  return { ok: true, root: resolution.root };
}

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

/** Searched-root suffix for empty/no-match results: basename + corpus size (#3858). */
function searchedSuffix(root: string, pages: number): string {
  return ` (searched ${pages} page${pages === 1 ? '' : 's'} in ${basename(root)}/.omc/wiki)`;
}

/** Searched-scope suffix for an index search with no hits: the number of indexed wiki pages in the scopes read. */
async function indexedSuffix(root: string): Promise<string> {
  const store = await openMemoryIndex(root);
  try {
    const scopes = memoryScopes();
    const count = store.db
      .prepare(`SELECT COUNT(*) AS n FROM documents WHERE kind = 'wiki' AND scope IN (${scopes.map(() => '?').join(', ')})`)
      .get(...scopes) as { n: number };
    return ` (searched ${count.n} indexed wiki page${count.n === 1 ? '' : 's'} in scopes ${scopes.join(', ')})`;
  } finally {
    store.close();
  }
}

// ============================================================================
// wiki_ingest
// ============================================================================

export const wikiIngestTool: ToolDefinition<{
  title: z.ZodString;
  content: z.ZodString;
  tags: z.ZodArray<z.ZodString>;
  category: z.ZodEnum<typeof WIKI_CATEGORIES>;
  sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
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
    sources: z.array(z.string().max(100)).max(10).optional().describe('Source identifiers (e.g., session IDs)'),
    confidence: z.enum(['high', 'medium', 'low']).optional().describe('Confidence level (default: medium)'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args: WikiIngestToolArgs) => {
    try {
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

      const result = ingestKnowledge(root, {
        title: args.title,
        content: args.content,
        tags: args.tags,
        category: args.category as WikiCategory,
        sources: args.sources,
        confidence: args.confidence as 'high' | 'medium' | 'low' | undefined,
        relations: args.relations,
        aliases: args.aliases,
      });

      return {
        content: [{
          type: 'text' as const,
          text: `Wiki ingest complete.\n- Created: ${result.created.join(', ') || 'none'}\n- Updated: ${result.updated.join(', ') || 'none'}\n- Total affected: ${result.totalAffected}${formatRelationOutcome(result)}`,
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
interface WikiQueryArgs {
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
      // With OMC_MEMORY_INDEX=1 the FTS index answers; null means it is unusable and the keyword search runs.
      const search = memoryIndexEnabled()
        ? await searchMemoryWiki(root, args.query, {
          tags: args.tags,
          category: args.category as WikiCategory | undefined,
          limit: args.limit ?? 20,
          mode: args.mode,
        })
        : null;
      const indexed = search?.matches ?? null;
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
          ],
        }))
        : queryWiki(root, args.query, {
          tags: args.tags,
          category: args.category as WikiCategory | undefined,
          limit: args.limit,
        }).map(m => ({
          filename: m.page.filename,
          title: m.page.frontmatter.title,
          category: m.page.frontmatter.category,
          confidence: m.page.frontmatter.confidence,
          tags: m.page.frontmatter.tags,
          score: m.score,
          lines: [`**Snippet:** ${m.snippet}`],
        }));

      const pausedNote = search?.vectorPaused ? 'vector_paused: true\n\n' : '';
      if (matches.length === 0) {
        const searched = search ? await indexedSuffix(root) : searchedSuffix(root, listPages(root).length);
        return {
          content: [{
            type: 'text' as const,
            text: `${pausedNote}No wiki pages match "${args.query}".${searched}`,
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
          text: `## Wiki Query: "${args.query}"\n\n${pausedNote}${matches.length} results:\n\n${results.join('\n\n')}`,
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
  description: 'Quick-add a wiki page. Simpler than wiki_ingest — creates a single page directly.',
  schema: {
    title: z.string().max(200).describe('Page title (max 200 chars)'),
    content: z.string().max(50_000).describe('Page content in markdown (max 50KB)'),
    tags: z.array(z.string().max(50)).max(20).optional().describe('Tags (default: [])'),
    category: z.enum(WIKI_CATEGORIES).optional().describe('Category (default: reference)'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args: WikiAddArgs) => {
    try {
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
      if (readPage(root, slug)) {
        return {
          content: [{
            type: 'text' as const,
            text: `Page "${slug}" already exists. Use wiki_ingest to merge content into it, or wiki_delete to remove it first.`,
          }],
          isError: true,
        };
      }

      // Delegate to ingest for consistent page creation
      const result = ingestKnowledge(root, {
        title: args.title,
        content: args.content,
        tags: args.tags || [],
        category: (args.category || 'reference') as WikiCategory,
        aliases: args.aliases,
      });

      return {
        content: [{
          type: 'text' as const,
          text: `Wiki page created: ${result.created[0]}\nPath: .omc/wiki/${result.created[0]}`,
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

export const wikiListTool: ToolDefinition<{
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_list',
  description: 'List all wiki pages with summaries. Reads the auto-maintained index.',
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
            text: `Error listing wiki: ${resolved.error.message}`,
          }],
          isError: true,
        };
      }
      const root = resolved.root;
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
function formatPageText(root: string, page: WikiPage): string {
  const fm = page.frontmatter;
  const links = resolveStoredLinks(page, linked => readPage(root, linked));
  const header = [
    `## ${fm.title}`,
    `**Category:** ${fm.category} | **Confidence:** ${fm.confidence} | **Updated:** ${fm.updated}`,
    `**Tags:** ${fm.tags.join(', ')}`,
    links.length > 0 ? `**Links:** ${links.join(', ')}` : '',
    fm.sources.length > 0 ? `**Sources:** ${fm.sources.join(', ')}` : '',
    '',
  ].filter(Boolean).join('\n');
  return `${header}\n${page.content}`;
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
  handler: async (args) => {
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
      const filename = resolvePageReference(root, args.page);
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
          text: formatPageText(root, page),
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
    'Id from wiki_query (its **Id:** line): wiki:<slug> or global:<slug>. Or note:<timestamp>, directive:<timestamp> or notepad:main, as omc memory search lists them.',
  ),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

/**
 * wiki_read with the id argument; registered only when OMC_MEMORY_INDEX=1. A `page` is read as wiki_read
 * reads it; an `id` reads any memory item, and its wiki page is read the same way.
 */
export const wikiReadIndexTool: ToolDefinition<typeof wikiReadIndexSchema> = {
  ...wikiReadTool,
  description: 'Read a wiki page by filename or slug, or any memory item by id (wiki:<slug>, global:<slug>, note:<timestamp>, directive:<timestamp>, notepad:main).',
  schema: wikiReadIndexSchema,
  handler: async (args: { page?: string; id?: string; workingDirectory?: string }) => {
    if (args.id === undefined) {
      if (args.page === undefined) {
        return {
          content: [{ type: 'text' as const, text: 'Give a page or an id.' }],
          isError: true,
        };
      }
      return wikiReadTool.handler({ page: args.page, workingDirectory: args.workingDirectory });
    }
    if (args.id.startsWith('wiki:')) {
      return wikiReadTool.handler({ page: args.id.slice('wiki:'.length), workingDirectory: args.workingDirectory });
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
      const doc = await findMemoryDoc(resolved.root, args.id);
      if (!doc) {
        return {
          content: [{ type: 'text' as const, text: `Memory item not found: ${args.id}` }],
          isError: true,
        };
      }
      return {
        content: [{
          type: 'text' as const,
          text: `## ${doc.title}\n**Kind:** ${doc.kind} | **Origin:** ${doc.origin} | **Updated:** ${new Date(doc.updatedAt).toISOString()}\n\n${doc.content}`,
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
      const found = readAllPages(root).filter(page => {
        const fm = page.frontmatter;
        return page.filename.replace(/\.md$/, '').toLowerCase() === wantedSlug
          || fm.title.toLowerCase() === wanted
          || (fm.aliases ?? []).some(alias => alias.toLowerCase() === wanted);
      });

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
          text: formatPageText(root, found[0]),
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
export function wikiToolsFor(graphMode: boolean, memoryIndex = false, vectors = false) {
  const base = graphMode
    ? [wikiIngestGraphTool, ...wikiTools.filter(tool => tool !== wikiIngestTool)]
    : wikiTools;
  if (!memoryIndex) return base;
  return [
    ...base.map(tool => {
      if (tool === wikiIngestTool) return wikiIngestIndexTool;
      if (tool === wikiIngestGraphTool) return wikiIngestGraphIndexTool;
      if (tool === wikiQueryTool) return wikiQueryIndexToolFor(vectors);
      if (tool === wikiAddTool) return wikiAddIndexTool;
      if (tool === wikiReadTool) return wikiReadIndexTool;
      return tool;
    }),
    wikiLookupTool,
  ];
}
