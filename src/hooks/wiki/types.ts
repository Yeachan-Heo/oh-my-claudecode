/**
 * Wiki Types
 *
 * Type definitions for the LLM Wiki knowledge layer.
 * Inspired by Karpathy's LLM Wiki concept — persistent, self-maintained
 * markdown knowledge base that compounds over time.
 */

// ============================================================================
// Page Schema
// ============================================================================

/** Current schema version for wiki pages. Bump on breaking frontmatter changes. */
export const WIKI_SCHEMA_VERSION = 1;

/** YAML frontmatter for a wiki page. */
export interface WikiPageFrontmatter {
  /** Page title (human-readable) */
  title: string;
  /** Searchable tags */
  tags: string[];
  /** ISO timestamp of page creation */
  created: string;
  /** ISO timestamp of last update */
  updated: string;
  /** Session IDs or sources that contributed to this page */
  sources: string[];
  /** Filenames of linked pages (cross-references) */
  links: string[];
  /** Page category */
  category: WikiCategory;
  /** Confidence level of the knowledge */
  confidence: 'high' | 'medium' | 'low';
  /** Schema version for future migration support */
  schemaVersion: number;
  /** Other surface forms of the page's entity (graph mode) */
  aliases?: string[];
  /** Typed relations asserted by this page (graph mode) */
  relations?: WikiRelation[];
  /** Filenames of pages merged into this one (graph mode) */
  merged_from?: string[];
  /** Write count of the page, starting at 1; set only with OMC_WIKI_HISTORY=1 */
  revision?: number;
  /** active until a lifecycle operation supersedes or withdraws the page */
  lifecycle?: WikiLifecycle;
  /** Filename of the page that replaced this one */
  superseded_by?: string;
  /** Filenames of pages this one replaced */
  supersedes?: string[];
  /** World time from which the content holds */
  valid_from?: string;
  /** World time until which the content holds */
  valid_until?: string;
  /** Time of the last lifecycle change */
  lifecycle_at?: string;
  /** Why the page was superseded or withdrawn */
  lifecycle_reason?: string;
  /** Set by the memory write guard when a write conflicts with this page */
  conflicted?: boolean;
  /** Ids of the memory items this page conflicts with (wiki:<slug>, note:<timestamp>, directive:<timestamp>) */
  conflict_with?: string[];
  /** Owner approval: the recall hook (OMC_MEMORY_RECALL) may inject recall_summary for this page */
  recall?: boolean;
  /** The approved text the recall hook injects for this page */
  recall_summary?: string;
  /** Who wrote the page: the owner, an agent, an import or the team */
  origin?: WikiOrigin;
  /** Short quote or link the page rests on */
  evidence?: string;
  /** Files, issue numbers or components the page is about; matched exactly */
  about?: string[];
  /** Where an imported page came from; one JSON line in the frontmatter */
  imported_from?: WikiImportedFrom;
  /** Raw frontmatter lines of keys this version does not know, written back unchanged */
  extra?: string[];
}

/** Who wrote a page. */
export type WikiOrigin = 'owner' | 'agent' | 'imported' | 'team';

/**
 * The source entry an imported page was made from. Fields this version does not name are kept as they are, so a later version
 * that writes them back keeps them.
 */
export interface WikiImportedFrom {
  /** The memory system the entry came from, e.g. reverie */
  system: string;
  /** The id the source system gave the entry */
  id: string;
  /** The layer of the source entry */
  layer: string;
  subtype?: string;
  created_at?: string;
  valid_from?: string;
  source?: string;
  /** Confidence of the source entry, as the source system gave it: a finite number */
  confidence?: number;
  superseded_by?: string;
  /** Links of the source entry; every value is text or a finite number */
  edges?: Array<Record<string, string | number>>;
  source_digest?: string;
  page_digest?: string;
}

/** Lifecycle of a page: active, replaced by another page, or withdrawn. */
export type WikiLifecycle = 'active' | 'superseded' | 'withdrawn';

/** A typed relation from a page to another page, with the sentence that states it. */
export interface WikiRelation {
  /** Relation name from the SCHEMA.md Relations table, e.g. CONTRIBUTED_TO */
  rel: string;
  /** Target page filename */
  to: string;
  /** Source identifier (e.g. a raw file path) */
  source: string;
  /** Quote from the source that states the relation */
  evidence: string;
  /** Optional validity start */
  since?: string;
  /** Optional confidence */
  confidence?: 'high' | 'medium' | 'low';
}

/** Supported page categories. */
export type WikiCategory =
  | 'architecture'
  | 'decision'
  | 'pattern'
  | 'debugging'
  | 'environment'
  | 'session-log'
  | 'reference'
  | 'convention';

/** A wiki page: frontmatter + markdown content + filename. */
export interface WikiPage {
  /** Filename without path (e.g., "auth-architecture.md") */
  filename: string;
  /** Parsed YAML frontmatter */
  frontmatter: WikiPageFrontmatter;
  /** Markdown content (everything after the frontmatter) */
  content: string;
}

// ============================================================================
// Operations
// ============================================================================

/** Log entry for wiki operations (appended to log.md). */
export interface WikiLogEntry {
  /** ISO timestamp */
  timestamp: string;
  /** Type of operation */
  operation: 'ingest' | 'query' | 'lint' | 'add' | 'delete' | 'audit' | 'lifecycle';
  /** Filenames of pages affected */
  pagesAffected: string[];
  /** Human-readable summary */
  summary: string;
}

/** A relation proposed on ingest (graph mode). `to` is a page title or filename. */
export interface WikiRelationInput {
  rel: string;
  to: string;
  evidence: string;
  source?: string;
  since?: string;
  confidence?: 'high' | 'medium' | 'low';
}

/** Input for the ingest operation. */
export interface WikiIngestInput {
  /** Page title */
  title: string;
  /** Markdown content to ingest */
  content: string;
  /** Searchable tags */
  tags: string[];
  /** Page category */
  category: WikiCategory;
  /** Source identifier (e.g., session ID) */
  sources?: string[];
  /** Sources taken off the page, as stored (e.g. file:src/gone.ts). Only this takes a source off a page. */
  removeSources?: string[];
  /** Confidence level */
  confidence?: 'high' | 'medium' | 'low';
  /** Other names of the page's entity; merged into the existing aliases on a later ingest */
  aliases?: string[];
  /** Typed relations to record on this page (graph mode only) */
  relations?: WikiRelationInput[];
}

/** A proposed relation that was not stored, with the reason. */
export interface WikiRejectedRelation {
  rel: string;
  to: string;
  reason: string;
}

/** Result of an ingest operation. */
export interface WikiIngestResult {
  /** Pages that were created */
  created: string[];
  /** Pages that were updated (merged) */
  updated: string[];
  /** Total pages affected */
  totalAffected: number;
  /** File sources stored without a hash (missing, outside the project or not a regular file); they are not checked on read */
  unhashed: string[];
  /** Sources taken off the page by removeSources */
  removed: string[];
  /** Kept file sources whose file is not a project file now */
  missing: string[];
  /** Relations that failed validation; the page is saved without them. Set only when relations were given. */
  rejectedRelations?: WikiRejectedRelation[];
  /** Set when relations were given but ignored, e.g. "graph mode off" */
  notice?: string;
  /** Set when an ingest replaced an unreadable list of the page; names the lists and the raw lines that left the page */
  warning?: string;
}

/** Options for wiki query. */
export interface WikiQueryOptions {
  /** Filter by tags (OR match) */
  tags?: string[];
  /** Filter by category */
  category?: WikiCategory;
  /** Maximum results to return */
  limit?: number;
  /** Include superseded and withdrawn pages (OMC_WIKI_HISTORY=1); default is active pages only */
  includeInactive?: boolean;
  /** Record time: search the pages as recorded at or before this instant (OMC_WIKI_HISTORY=1) */
  knownAsOf?: string;
  /** World time: search the versions that hold at this instant (OMC_WIKI_HISTORY=1) */
  asOf?: string;
}

/** A single query match. */
export interface WikiQueryMatch {
  /** The matched page */
  page: WikiPage;
  /** Relevance snippet showing the match context */
  snippet: string;
  /** Match score (higher = more relevant) */
  score: number;
}

// ============================================================================
// Lint
// ============================================================================

/** Severity levels for lint issues. */
export type WikiLintSeverity = 'error' | 'warning' | 'info';

/** Types of lint issues. */
export type WikiLintIssueType =
  | 'orphan'
  | 'stale'
  | 'broken-ref'
  | 'low-confidence'
  | 'oversized'
  | 'structural-contradiction'
  | 'relation-invalid'
  | 'relation-dead'
  | 'alias-shared'
  | 'relation-vocab-drift'
  | 'superseded-link'
  | 'validity-expired'
  | 'claim-contradiction'
  | 'claim-health'
  | 'privacy-review'
  | 'low-utility';

/** A single lint issue. */
export interface WikiLintIssue {
  /** Page with the issue */
  page: string;
  /** Severity level */
  severity: WikiLintSeverity;
  /** Issue type */
  type: WikiLintIssueType;
  /** Human-readable description */
  message: string;
}

/** Full lint report. */
export interface WikiLintReport {
  /** All issues found */
  issues: WikiLintIssue[];
  /** Summary statistics */
  stats: {
    totalPages: number;
    orphanCount: number;
    staleCount: number;
    brokenRefCount: number;
    lowConfidenceCount: number;
    oversizedCount: number;
    contradictionCount: number;
    /** Claim checks (OMC_WIKI_CLAIMS=1); counted apart from the structural contradictions */
    claimContradictionCount: number;
  };
}

// ============================================================================
// Configuration
// ============================================================================

/** Wiki configuration (from .omc-config.json). */
export interface WikiConfig {
  /** Days after which a page is considered stale (default: 30) */
  staleDays: number;
  /** Maximum page content size in bytes before lint warns (default: 10240) */
  maxPageSize: number;
}

/** Default wiki configuration. */
export const DEFAULT_WIKI_CONFIG: WikiConfig = {
  staleDays: 30,
  maxPageSize: 10_240, // 10KB
};
