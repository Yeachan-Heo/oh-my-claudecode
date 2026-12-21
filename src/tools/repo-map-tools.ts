/**
 * repo_map: a ranked map of the definitions in a directory, cut to a token budget.
 *
 * Algorithm after aider (Apache-2.0): a file that refers to a name defined in another file links to
 * that file; the ranking is PageRank over those links, personalised to the focus files and the
 * recently changed files. The code here is written from that description.
 */

import { execFileSync } from "child_process";
import { createHash } from "crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { dirname, join, relative, resolve, sep } from "path";
import { z } from "zod";
import { getOmcRoot } from "../lib/worktree-paths.js";
import {
  extractSymbols,
  SYMBOL_LANGUAGES,
  type FileSymbols,
  type SymbolDef,
  type SymbolRef,
} from "../lib/symbol-extract.js";
import {
  AST_GREP_RECOVERY_GUIDANCE,
  getFilesForLanguage,
  getSgModule,
  validateToolPath,
} from "./ast-tools.js";

const MAX_FILES = 1000;
const FIRST_PASS_MS = 20_000;
const DEFAULT_BUDGET_TOKENS = 1024;
const MAX_BUDGET_TOKENS = 4096;
const BYTES_PER_TOKEN = 4;
const RECENT_FILES = 20;
const RECENT_COMMITS = 50;
// A name defined in more files than this carries no link (common names such as `get`).
const MAX_DEFINERS = 5;
const DAMPING = 0.85;
const ITERATIONS = 30;
const CACHE_VERSION = 1;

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

function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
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

/** Files changed in the last commits, most recent first, relative to root. */
function recentGitFiles(root: string): string[] {
  let output: string;
  try {
    output = execFileSync(
      "git",
      ["-C", root, "log", "--relative", `-n${RECENT_COMMITS}`, "--name-only", "--format="],
      { encoding: "utf-8", timeout: 5_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    // Not a git repository, or git is not installed: no recent files.
    return [];
  }
  const seen = new Set<string>();
  for (const line of output.split("\n")) {
    if (line) seen.add(toPosix(line));
    if (seen.size >= RECENT_FILES) break;
  }
  return [...seen];
}

/**
 * The source files to map, at most MAX_FILES of them. Files named by `priority` (focus and recently
 * changed files) come first. The rest are taken round-robin across SYMBOL_LANGUAGES, each language in
 * path order, so one large language cannot fill the cap by itself.
 */
function selectSourceFiles(
  root: string,
  priority: Set<string>,
): { selected: string[]; available: number; counts: [string, number][] } {
  const perLanguage = SYMBOL_LANGUAGES.map((lang) =>
    getFilesForLanguage(root, lang, Number.POSITIVE_INFINITY).files.sort(),
  );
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

/**
 * PageRank over the files. A file links to each file that defines a name it refers to (one link per
 * defining file, weight = square root of the number of references). Files without links spread their
 * rank over the personalisation set. Returns one rank per entry of `files`.
 */
function rankFiles(files: ScannedFile[], personal: Set<string>): number[] {
  const n = files.length;
  const definers = new Map<string, Set<number>>();
  files.forEach((file, i) => {
    for (const def of file.defs) {
      let set = definers.get(def.name);
      if (!set) {
        set = new Set();
        definers.set(def.name, set);
      }
      set.add(i);
    }
  });

  const links: Map<number, number>[] = files.map(() => new Map());
  files.forEach((file, i) => {
    const counts = new Map<string, number>();
    for (const ref of file.refs) counts.set(ref.name, (counts.get(ref.name) ?? 0) + 1);
    for (const [name, count] of counts) {
      const targets = definers.get(name);
      if (!targets || targets.size > MAX_DEFINERS) continue;
      for (const j of targets) {
        if (j === i) continue;
        links[i].set(j, (links[i].get(j) ?? 0) + Math.sqrt(count));
      }
    }
  });
  const linkTotal = links.map((map) => [...map.values()].reduce((sum, w) => sum + w, 0));

  const personalIndexes = files
    .map((file, i) => (personal.has(file.rel) ? i : -1))
    .filter((i) => i >= 0);
  const teleport = new Array<number>(n).fill(personalIndexes.length === 0 ? 1 / n : 0);
  for (const i of personalIndexes) teleport[i] = 1 / personalIndexes.length;

  let rank = teleport.slice();
  for (let iteration = 0; iteration < ITERATIONS; iteration++) {
    const next = new Array<number>(n).fill(0);
    let dangling = 0;
    for (let i = 0; i < n; i++) {
      if (linkTotal[i] === 0) {
        dangling += rank[i];
        continue;
      }
      for (const [j, weight] of links[i]) {
        next[j] += (DAMPING * rank[i] * weight) / linkTotal[i];
      }
    }
    for (let i = 0; i < n; i++) {
      next[i] += (1 - DAMPING) * teleport[i] + DAMPING * dangling * teleport[i];
    }
    rank = next;
  }
  return rank;
}

function lineCost(line: string): number {
  return Buffer.byteLength(line) + 1;
}

/**
 * Lines of the map in rank order. A file gets its header line only with its first definition, and
 * the map stops at the first line that does not fit: a lower-ranked file is never shown before a
 * higher-ranked one is cut.
 */
function renderBody(ranked: ScannedFile[], budgetBytes: number): string[] {
  const lines: string[] = [];
  let used = 0;
  for (const file of ranked) {
    const header = `${file.rel}:`;
    const defLines = file.defs.map((def) => `  L${def.line} ${def.signature}`);
    if (used + lineCost(header) + lineCost(defLines[0]) > budgetBytes) return lines;
    lines.push(header, defLines[0]);
    used += lineCost(header) + lineCost(defLines[0]);
    for (const line of defLines.slice(1)) {
      if (used + lineCost(line) > budgetBytes) return lines;
      lines.push(line);
      used += lineCost(line);
    }
  }
  return lines;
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
  handler: async (args: {
    focus?: string[];
    budget_tokens?: number;
    path?: string;
  }) => {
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
      const { selected, available, counts } = selectSourceFiles(root, personal);
      const scan = await scanFolder(root, selected, readCache(cacheFile));
      if (scan.changed) writeCache(cacheFile, scan.cache);

      const ranks = rankFiles(scan.scanned, personal);
      const ranked = scan.scanned
        .map((file, i) => ({ file, rank: ranks[i] }))
        .filter((entry) => entry.file.defs.length > 0)
        .sort((a, b) => b.rank - a.rank || (a.file.rel < b.file.rel ? -1 : a.file.rel > b.file.rel ? 1 : 0))
        .map((entry) => entry.file);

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
  },
};
