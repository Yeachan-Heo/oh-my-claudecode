/**
 * Wiki Storage
 *
 * File I/O layer for the LLM Wiki knowledge base.
 * All write operations go through a wiki-wide mutex (withWikiLock)
 * to prevent concurrent corruption.
 *
 * Storage layout:
 *   .omc/wiki/
 *   ├── index.md      (auto-maintained catalog)
 *   ├── log.md         (append-only operation chronicle)
 *   ├── page-slug.md   (knowledge pages)
 *   └── ...
 */
import { type WikiPage, type WikiPageFrontmatter, type WikiLogEntry } from './types.js';
/** Graph schema. */
export declare const SCHEMA_FILE = "SCHEMA.md";
/** True for a file name that holds a wiki page: a `.md` file that is not reserved. */
export declare function isPageFilename(filename: string): boolean;
/** Whether two paths name the same file: the same device and inode. False when either cannot be read. */
export declare function isSameFile(first: string, second: string): boolean;
/** Get the wiki directory path. */
export declare function getWikiDir(root: string): string;
/** Ensure wiki directory exists and is git-ignored. */
export declare function ensureWikiDir(root: string): string;
export interface WikiLockOptions {
    /** Maximum time to wait for the wiki lock. Ordinary callers retain the existing 5s default. */
    timeoutMs?: number;
    /** Optional absolute deadline for worker-owned work. */
    deadlineAt?: number;
}
/**
 * Execute a function under the wiki-wide file lock.
 * All write operations MUST go through this boundary.
 *
 * Uses synchronous file lock (withFileLockSync) because wiki operations
 * are called from sync hook contexts (notepad pattern).
 */
export declare function withWikiLock<T>(root: string, fn: () => T, options?: WikiLockOptions): T;
/**
 * Parse YAML frontmatter from markdown content.
 * Expects content starting with `---\n...\n---\n`.
 */
export declare function parseFrontmatter(raw: string): {
    frontmatter: WikiPageFrontmatter;
    content: string;
} | null;
/**
 * Serialize frontmatter + content to markdown string.
 */
export declare function serializePage(page: WikiPage): string;
/** Read a single wiki page by filename. Returns null if not found or unparseable. */
export declare function readPage(root: string, filename: string): WikiPage | null;
/** True when a page file exists, even if its frontmatter does not parse (readPage returns null for that). */
export declare function pageFileExists(root: string, filename: string): boolean;
/** List all wiki page filenames (excluding index.md and log.md). */
export declare function listPages(root: string): string[];
/** Read a page from its file, for a page outside the project wiki (the global library). Null when it cannot be read. */
export declare function readPageFile(filePath: string, filename: string): WikiPage | null;
/** Read all wiki pages. */
export declare function readAllPages(root: string): WikiPage[];
/** Read index.md content. Returns null if not found. */
export declare function readIndex(root: string): string | null;
/** Read log.md content. Returns null if not found. */
export declare function readLog(root: string): string | null;
/** Who writes a page, recorded in the history row of the version that write replaces. */
export interface WikiWriteMeta {
    op: string;
    requestId?: string;
}
/**
 * Write a wiki page to disk. MUST be called inside withWikiLock.
 * With OMC_WIKI_HISTORY=1 the replaced version is kept and the page gets its next revision.
 */
export declare function writePageUnsafe(root: string, page: WikiPage, meta?: WikiWriteMeta): void;
/** Delete a wiki page and its history. MUST be called inside withWikiLock. */
export declare function deletePageUnsafe(root: string, filename: string): boolean;
/**
 * Regenerate index.md from all pages. MUST be called inside withWikiLock.
 *
 * Format:
 * # Wiki Index
 * ## Category
 * - [Title](filename) — first line of content
 */
export declare function updateIndexUnsafe(root: string): void;
/** True for a page that is served by default: not superseded and not withdrawn. */
export declare function isActivePage(page: WikiPage): boolean;
/** False for a superseded or withdrawn page, whatever the history switch says. */
export declare function hasActiveLifecycle(page: WikiPage): boolean;
/** The index.md text for these pages, grouped by category. */
export declare function renderIndex(pages: WikiPage[], generatedAt: string): string;
/** Append a log entry to log.md. MUST be called inside withWikiLock. */
export declare function appendLogUnsafe(root: string, entry: WikiLogEntry): void;
/**
 * Write the reserved environment.md page. MUST be called inside withWikiLock.
 *
 * environment.md is a reserved file (excluded from index/listPages and
 * rejected by writePageUnsafe), so project-memory feeding gets a dedicated
 * write path — mirroring updateIndexUnsafe and appendLogUnsafe.
 */
export declare function writeEnvironmentUnsafe(root: string, page: WikiPage): void;
/** Write a page with automatic locking and index/log update. */
export declare function writePage(root: string, page: WikiPage, meta?: WikiWriteMeta): void;
/** Delete a page with automatic locking and index update. */
export declare function deletePage(root: string, filename: string): boolean;
/** Append a log entry with automatic locking. */
export declare function appendLog(root: string, entry: WikiLogEntry): void;
/**
 * Convert a title to a filename slug.
 *
 * To find the page of a title, use resolvePageFilename: pages saved by older
 * versions can have another name.
 */
export declare function titleToSlug(title: string): string;
type PageLookup = (filename: string) => WikiPage | null | undefined;
/**
 * Get the filename of the page with this title, whether or not it exists yet.
 *
 * Long ASCII titles used to be cut to 64 characters without a hash.
 * Titles that mix ASCII and other letters used to be saved under the ASCII part
 * alone ("jwt.md"), and titles without ASCII letters or digits under a shorter
 * hash ("page-569e44af.md"). Such a page keeps its name as long as it has this title.
 */
export declare function resolvePageFilename(root: string, title: string): string;
/**
 * Get the filename of a page named either by its title or by its filename ("billing.md"). A name ending in .md is a
 * filename when that page exists; otherwise it is a title. A historical read also takes the filename of a page that is
 * archived by a merge but has stored versions.
 */
export declare function resolvePageReference(root: string, name: string, historical?: boolean): string;
/** Get the names in the [[wiki-link]] references of a text. */
export declare function extractWikiLinkNames(content: string): string[];
/**
 * Get the links of a page, with legacy names replaced by the current ones.
 *
 * Links are stored as filenames, so "[[JWT 만료 정책]]" can be stored as "jwt.md"
 * while its page is now "jwt-e139ecc177c37cb5.md". The titles are still in the content.
 * A stored link is dropped only when it has no page and every title behind it
 * has one under another name.
 */
export declare function resolveStoredLinks(page: WikiPage, getPage: PageLookup): string[];
export {};
