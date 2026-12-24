/**
 * repo_map: a ranked map of the definitions in a directory, cut to a token budget.
 *
 * Algorithm after aider (Apache-2.0): a file that refers to a name defined in another file links to
 * that file; the ranking is PageRank over those links, personalised to the focus files and the
 * recently changed files. The code here is written from that description.
 */

import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import { z } from "zod";
import { getOmcRoot } from "../lib/worktree-paths.js";
import {
  extractSymbols,
  SYMBOL_LANGUAGES,
  type FileSymbols,
  type SymbolDef,
  type SymbolRef,
} from "../lib/symbol-extract.js";
import { orderByRank, recentGitFiles, renderBody, toPosix } from "../../scripts/lib/repo-map-core.mjs";
import {
  BYTES_PER_TOKEN,
  CACHE_VERSION,
  DEFAULT_BUDGET_TOKENS,
  MAX_BUDGET_TOKENS,
} from "../../scripts/lib/repo-map-config.mjs";
import {
  AST_GREP_RECOVERY_GUIDANCE,
  getFilesForLanguages,
  getSgModule,
  validateToolPath,
  type WalkLimit,
} from "./ast-tools.js";

const MAX_FILES = 1000;
const FIRST_PASS_MS = 20_000;
// The background refresh lists the folder for at most this long and this many directory entries. A manual repo_map call is not bounded.
const REFRESH_LIST_MS = 30_000;
const REFRESH_MAX_ENTRIES = 200_000;

interface CachedFile {
  mtimeMs: number;
  size: number;
  lang: string;
  defs: SymbolDef[];
  refs: SymbolRef[];
}

interface ScannedFile {
  rel: string;
  defs: SymbolDef[];
  refs: SymbolRef[];
}

function text(message: string) {
  return { content: [{ type: "text" as const, text: message }] };
}

/** The cached entries whose file is still in the folder: a listing cut at the limit keeps these, never the entries of deleted files. */
function keepExisting(root: string, files: Record<string, CachedFile>): Record<string, CachedFile> {
  return Object.fromEntries(Object.entries(files).filter(([rel]) => existsSync(join(root, rel))));
}

/** One cache file per scanned folder, under the OMC state directory. */
function cachePath(root: string): string {
  const key = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return join(getOmcRoot(root), "state", "repo-map", `${key}.json`);
}

function readCache(path: string): Record<string, CachedFile> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      version?: number;
      files?: Record<string, CachedFile>;
    };
    return parsed.version === CACHE_VERSION && parsed.files ? parsed.files : {};
  } catch {
    // No cache yet, or an unreadable one: the map is rebuilt from the files.
    return {};
  }
}

function writeCache(path: string, files: Record<string, CachedFile>): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, files }));
  renameSync(tmp, path);
}

/**
 * The source files to map, at most MAX_FILES of them. Files named by `priority` (focus and recently
 * changed files) come first. The rest are taken round-robin across SYMBOL_LANGUAGES, each language in
 * path order, so one large language cannot fill the cap by itself.
 */
function selectSourceFiles(
  root: string,
  priority: Set<string>,
  limit?: WalkLimit,
): { selected: string[]; available: number; counts: [string, number][] } {
  // One walk for every language: the limit counts each entry once, so the languages share it.
  const listed = getFilesForLanguages(root, SYMBOL_LANGUAGES, Number.POSITIVE_INFINITY, limit);
  const perLanguage = SYMBOL_LANGUAGES.map((lang) => (listed.get(lang) ?? []).sort());
  const available = perLanguage.reduce((total, files) => total + files.length, 0);

  const selected = new Set<string>();
  for (const files of perLanguage) {
    for (const abs of files) {
      if (selected.size < MAX_FILES && priority.has(toPosix(relative(root, abs)))) selected.add(abs);
    }
  }
  const next = perLanguage.map(() => 0);
  let took = true;
  while (took && selected.size < MAX_FILES) {
    took = false;
    for (let i = 0; i < perLanguage.length && selected.size < MAX_FILES; i++) {
      const files = perLanguage[i];
      while (next[i] < files.length && selected.has(files[next[i]])) next[i] += 1;
      if (next[i] < files.length) {
        selected.add(files[next[i]]);
        next[i] += 1;
        took = true;
      }
    }
  }

  const counts = SYMBOL_LANGUAGES.map((lang, i) => [
    lang,
    perLanguage[i].filter((abs) => selected.has(abs)).length,
  ] as [string, number]).filter(([, count]) => count > 0);
  return { selected: [...selected].sort(), available, counts };
}

/**
 * Symbols of every source file. A file whose path, mtime and size match the cache is not parsed.
 * A file that is not cached is parsed only until the first pass has run for FIRST_PASS_MS.
 */
async function scanFolder(
  root: string,
  paths: string[],
  cache: Record<string, CachedFile>,
): Promise<{ scanned: ScannedFile[]; cache: Record<string, CachedFile>; total: number; partial: boolean; changed: boolean }> {
  const deadline = Date.now() + FIRST_PASS_MS;
  const scanned: ScannedFile[] = [];
  const next: Record<string, CachedFile> = {};
  let partial = false;
  let changed = false;

  for (const abs of paths) {
    const rel = toPosix(relative(root, abs));
    let mtimeMs: number;
    let size: number;
    try {
      const stats = statSync(abs);
      mtimeMs = stats.mtimeMs;
      size = stats.size;
    } catch {
      // Removed since the listing.
      continue;
    }

    const hit = cache[rel];
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
      next[rel] = hit;
      scanned.push({ rel, defs: hit.defs, refs: hit.refs });
      continue;
    }
    if (Date.now() > deadline) {
      partial = true;
      continue;
    }

    // Yield between parses so the MCP server answers its other requests during a first pass.
    await new Promise<void>((resolve) => setImmediate(resolve));
    let symbols: FileSymbols | null;
    try {
      symbols = await extractSymbols(abs);
    } catch {
      // Unreadable file: it has no symbols in the map.
      continue;
    }
    changed = true;
    if (!symbols) continue;
    const entry: CachedFile = {
      mtimeMs: symbols.mtimeMs,
      size: symbols.size,
      lang: symbols.lang,
      defs: symbols.defs,
      refs: symbols.refs,
    };
    next[rel] = entry;
    scanned.push({ rel, defs: entry.defs, refs: entry.refs });
  }

  return { scanned, cache: next, total: paths.length, partial, changed };
}

// Algorithm after aider (Apache-2.0): see the file header.
export const repoMapTool = {
  name: "repo_map",
  description: `Ranked map of the definitions in a folder, cut to a token budget. Files whose names other files use rank first. Focus files and recently changed git files pull the ranking toward them. Each definition is printed as its line number and signature. At most ${MAX_FILES} source files are read; when there are more, the header says how many were read per language. The map is cached per file (path, mtime, size); the first pass over a large tree stops after 20 seconds and says so in its header.`,
  schema: {
    focus: z
      .array(z.string())
      .optional()
      .describe("Files to rank first, relative to the folder or absolute"),
    budget_tokens: z
      .number()
      .int()
      .min(1)
      .max(MAX_BUDGET_TOKENS)
      .optional()
      .describe(`Size of the map in tokens, about 4 bytes each (default: ${DEFAULT_BUDGET_TOKENS}, max: ${MAX_BUDGET_TOKENS})`),
    path: z
      .string()
      .optional()
      .describe("Folder to map (default: current directory)"),
  },
  handler: (args: { focus?: string[]; budget_tokens?: number; path?: string }) => mapFolder(args),
};

async function mapFolder(
  args: { focus?: string[]; budget_tokens?: number; path?: string },
  limit?: WalkLimit,
) {
    const { focus = [], budget_tokens = DEFAULT_BUDGET_TOKENS, path = "." } = args;

    try {
      const sg = await getSgModule();
      if (!sg) {
        return text(`@ast-grep/napi is not available.\n${AST_GREP_RECOVERY_GUIDANCE}`);
      }

      const root = resolve(validateToolPath(path));
      if (!statSync(root).isDirectory()) {
        return text(`repo_map maps a folder; ${path} is not a folder.`);
      }

      const cacheFile = cachePath(root);
      const personal = new Set<string>([
        ...focus.map((file) => toPosix(relative(root, resolve(root, file)))),
        ...recentGitFiles(root),
      ]);
      const { selected, available, counts } = selectSourceFiles(root, personal, limit);
      const previous = readCache(cacheFile);
      const scan = await scanFolder(root, selected, previous);
      // A listing cut at the limit did not reach every file: the cached entries it did not reach stay in the cache, unless their file is gone.
      if (scan.changed) writeCache(cacheFile, limit?.stopped ? { ...keepExisting(root, previous), ...scan.cache } : scan.cache);

      const ranked = orderByRank(scan.scanned, personal);

      const notes = [`# Repo map: ${ranked.length} files with definitions, budget ${budget_tokens} tokens`];
      if (available > selected.length) {
        const perLanguage = counts.map(([lang, count]) => `${lang} ${count}`).join(", ");
        notes.push(
          `Capped at ${MAX_FILES} source files: ${selected.length} of ${available} read (${perLanguage}). ` +
            "Files are taken round-robin across languages in path order; focus and recently changed files come first.",
        );
      }
      if (scan.partial) {
        notes.push(
          `Partial map: the first pass stopped after ${FIRST_PASS_MS / 1000} s; ${scan.scanned.length} of ${scan.total} files read.`,
        );
      }
      if (ranked.length === 0) {
        notes.push(`No definitions found in ${path}.`);
        return text(notes.join("\n"));
      }
      const body = renderBody(ranked, budget_tokens * BYTES_PER_TOKEN);
      return text([...notes, ...body].join("\n"));
    } catch (error) {
      return text(`Error in repo map: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/** The background refresh: maps the folder with the listing bounded by REFRESH_LIST_MS and maxEntries (REFRESH_MAX_ENTRIES unless a test passes less). */
export function refreshRepoMap(directory: string, maxEntries = REFRESH_MAX_ENTRIES) {
  return mapFolder({ path: directory }, { deadline: Date.now() + REFRESH_LIST_MS, maxEntries, seen: 0 });
}
