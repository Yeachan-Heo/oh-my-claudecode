/**
 * AST Tools using ast-grep
 *
 * Provides AST-aware code search and transformation:
 * - Pattern matching with meta-variables ($VAR, $$$)
 * - Code replacement while preserving structure
 * - Support for 25+ programming languages
 */

import { z } from "zod";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, statSync } from "fs";
import { execFileSync } from "child_process";
import { join, extname, resolve, normalize, relative, isAbsolute, dirname, sep } from "path";
import { createRequire } from "module";
import { spawnSync } from "node:child_process";
import { probeGitTopLevel } from "../lib/worktree-paths.js";
import {
  formatGroupedFiles,
  groupedOutputRoot,
  isGroupedOutputEnabled,
} from "./grouped-file-output.js";
import { isToolPathRestricted } from "../lib/security-config.js";
import { safeRealpath } from "../lib/safe-realpath.js";
import { atomicReplaceUserFileSync, type UserFileSnapshot } from "../lib/atomic-write.js";
import { AST_GREP_INSTALL_COMMAND, EMPTY_LEAF_KINDS } from "../features/enclosing-symbol/index.js";
export { enclosingSymbols } from "../features/enclosing-symbol/index.js";
export { codegraphExecutable, runCodegraphCli } from "./codegraph-tools.js";

// Dynamic import for @ast-grep/napi
// Graceful degradation: if the module is not available (e.g., in bundled/plugin context),
// tools will return a helpful error message instead of crashing
//
// IMPORTANT: Uses createRequire() (CJS resolution) instead of dynamic import() (ESM resolution)
// because ESM resolution does NOT respect NODE_PATH or Module._initPaths().
// In the MCP server plugin context, @ast-grep/napi is installed globally and resolved
// via NODE_PATH set in the bundle's startup banner.
let sgModule: typeof import("@ast-grep/napi") | null = null;
let sgLoadFailed = false;
let sgLoadError = "";
export const AST_GREP_RECOVERY_GUIDANCE =
  `Install the supported runtime with: ${AST_GREP_INSTALL_COMMAND}\n` +
  "Then restart Claude Code (or the MCP server) so @ast-grep/napi is reloaded.";

export async function getSgModule(): Promise<typeof import("@ast-grep/napi") | null> {
  if (sgLoadFailed) {
    return null;
  }
  if (!sgModule) {
    try {
      // Use createRequire for CJS-style resolution (respects NODE_PATH)
      const require = createRequire(
        import.meta.url || __filename || process.cwd() + "/",
      );
      sgModule = require("@ast-grep/napi") as typeof import("@ast-grep/napi");
    } catch {
      // Fallback to dynamic import for pure ESM environments
      try {
        sgModule = await import("@ast-grep/napi");
      } catch (error) {
        sgLoadFailed = true;
        sgLoadError = error instanceof Error ? error.message : String(error);
        return null;
      }
    }
  }
  return sgModule;
}

/**
 * Validate that a tool path is within the project root boundary.
 * Only enforced when OMC_RESTRICT_TOOL_PATHS=true.
 *
 * @param inputPath - The path parameter from tool invocation
 * @returns The resolved absolute path
 * @throws Error if path is outside project root when restriction is enabled
 */
export function validateToolPath(inputPath: string): string {
  const resolved = resolve(inputPath);

  if (!isToolPathRestricted()) {
    return resolved;
  }

  // Use the literal git toplevel (not the superproject-climbing getWorktreeRoot)
  // so a tool inside a submodule stays confined to that submodule (#3349 / PR #3350).
  const projectProbe = probeGitTopLevel(process.cwd());
  if (projectProbe.status !== 'ok') {
    throw new Error(
      `Path restricted: unable to verify the project root because the Git probe failed. ` +
        `Disable via security.restrictToolPaths in .claude/omc.jsonc or unset OMC_SECURITY.`,
    );
  }
  const projectRoot = projectProbe.root;
  const normalizedRoot = normalize(projectRoot);
  const normalizedPath = normalize(resolved);

  const rel = relative(normalizedRoot, normalizedPath);

  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `Path restricted: '${inputPath}' is outside the project root '${projectRoot}'. ` +
        `Disable via security.restrictToolPaths in .claude/omc.jsonc or unset OMC_SECURITY.`,
    );
  }

  // The lexical check does not follow symlinks. Compare real paths as well, so a
  // link under the root cannot reach a file outside it. A path that cannot be
  // resolved (for example a dangling link) is refused.
  let realRoot: string;
  let realPath: string;
  try {
    realRoot = safeRealpath(normalizedRoot, { strict: true });
    realPath = safeRealpath(normalizedPath, { strict: true });
  } catch (error) {
    throw new Error(
      `Path restricted: '${inputPath}' cannot be resolved (${(error as Error).message}). ` +
        `Disable via security.restrictToolPaths in .claude/omc.jsonc or unset OMC_SECURITY.`,
    );
  }

  const realRel = relative(realRoot, realPath);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new Error(
      `Path restricted: '${inputPath}' resolves outside the project root '${projectRoot}'. ` +
        `Disable via security.restrictToolPaths in .claude/omc.jsonc or unset OMC_SECURITY.`,
    );
  }

  return resolved;
}

/**
 * Convert lowercase language string to ast-grep Lang enum value
 * This provides type-safe language conversion without using 'as any'
 */
export function toLangEnum(
  sg: typeof import("@ast-grep/napi"),
  language: string,
): import("@ast-grep/napi").Lang {
  const langMap: Record<string, import("@ast-grep/napi").Lang> = {
    javascript: sg.Lang.JavaScript,
    typescript: sg.Lang.TypeScript,
    tsx: sg.Lang.Tsx,
    python: sg.Lang.Python,
    ruby: sg.Lang.Ruby,
    go: sg.Lang.Go,
    rust: sg.Lang.Rust,
    java: sg.Lang.Java,
    kotlin: sg.Lang.Kotlin,
    swift: sg.Lang.Swift,
    c: sg.Lang.C,
    cpp: sg.Lang.Cpp,
    csharp: sg.Lang.CSharp,
    html: sg.Lang.Html,
    css: sg.Lang.Css,
    json: sg.Lang.Json,
    yaml: sg.Lang.Yaml,
  };

  const lang = langMap[language];
  if (!lang) {
    throw new Error(
      `Unsupported language: ${language}. The loaded @ast-grep/napi runtime does not provide this language.\n${AST_GREP_RECOVERY_GUIDANCE}`,
    );
  }
  return lang;
}

/** Wall-clock budget for listing and searching the files of one ast tool call, in milliseconds. */
export const AST_GREP_TIME_BUDGET_MS = 20_000;

/** Most changes that ast_grep_replace lists in its output; the count still covers every change. */
const MAX_SHOWN_CHANGES = 50;

/** Most skipped files that ast_grep_replace names in its output; the rest are counted by reason. */
const MAX_SHOWN_SKIPPED = 20;

/** Files that ast_grep_search and ast_grep_replace read between two yields to the event loop, so the MCP server answers other requests during a long run. */
const FILES_PER_YIELD = 20;

export interface AstToolRunOptions {
  /** Wall-clock budget in milliseconds; defaults to AST_GREP_TIME_BUDGET_MS. */
  timeBudgetMs?: number;
  /** Clock in milliseconds since the epoch; defaults to Date.now. */
  now?: () => number;
}

// @ast-grep/napi 0.31.x aborts the whole process when Pattern::try_new finds no
// node or more than one node, because it unwraps the error inside a
// non-unwinding Rust frame. The language's expando character must be applied
// before parsing so meta-variables in languages where `$` is not an identifier
// character (for example Python `$X = $Y`) still parse to the same nodes.
const PATTERN_EXPANDO_CHAR: Record<string, string> = {
  c: "_",
  cpp: "_",
  css: "_",
  csharp: "µ",
  go: "µ",
  html: "z",
  kotlin: "µ",
  python: "µ",
  ruby: "µ",
  rust: "µ",
  swift: "µ",
};

export function preProcessAstPattern(language: string, pattern: string): string {
  const expando = PATTERN_EXPANDO_CHAR[language];
  if (!expando) return pattern;

  let processed = "";
  let dollarCount = 0;
  for (const char of pattern) {
    if (char === "$") {
      dollarCount++;
      continue;
    }
    const codePoint = char.codePointAt(0) ?? 0;
    const needsExpando =
      (codePoint >= 65 && codePoint <= 90) || char === "_" || dollarCount === 3;
    processed += (needsExpando ? expando : "$").repeat(dollarCount);
    dollarCount = 0;
    processed += char;
  }
  const trailing = dollarCount === 3 ? expando : "$";
  return processed + trailing.repeat(dollarCount);
}

// True when the tree has an ERROR node, or a zero-width leaf with a kind, which tree-sitter inserts for a MISSING token.
// The empty leaves of EMPTY_LEAF_KINDS are not MISSING tokens.
function hasParseError(node: import("@ast-grep/napi").SgNode): boolean {
  if (node.kind() === "ERROR") return true;
  const children = node.children();
  if (children.length === 0) return node.kind() !== "" && !EMPTY_LEAF_KINDS.has(node.kind()) && node.text() === "";
  return children.some(hasParseError);
}

// Verdict of the child-process check, keyed by language and pattern: at most one process per pair.
// Only "accepted" and "rejected" are cached; an "inconclusive" probe (could not start or timed out) runs again next time.
type ProbeVerdict = "accepted" | "rejected" | "inconclusive";
const patternVerdicts = new Map<string, ProbeVerdict>();

const PATTERN_PROBE_TIMEOUT_MS = 5_000;

// Runs in a child process: parses the sample text and calls findAll() with the pattern read from stdin.
// An abort of @ast-grep/napi ends the process with a signal, so only a clean exit counts as accepted.
const PATTERN_PROBE_SCRIPT = `const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  const { lang, pattern, text } = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  const sg = require(process.argv[1]);
  sg.parse(sg.Lang[lang], text).root().findAll(pattern);
});`;

/**
 * Sample text for the probe: each meta-variable becomes a plain node, so the text has the shape of the pattern.
 */
function patternProbeText(pattern: string): string {
  return pattern.replace(/\$\$\$[A-Z_0-9]*/g, "a").replace(/\$[A-Z_][A-Z_0-9]*/g, "x");
}

/**
 * Runs findAll() with the pattern in a child process that loads the same @ast-grep/napi.
 * "accepted" when the child exits cleanly, "rejected" when it exits non-zero or aborts (SIGABRT), and
 * "inconclusive" when the child could not start, hit PATTERN_PROBE_TIMEOUT_MS (spawnSync reports both through
 * probe.error), or was killed by any other signal, such as SIGKILL from outside.
 */
function patternRunsInChild(
  sg: typeof import("@ast-grep/napi"),
  lang: import("@ast-grep/napi").Lang,
  pattern: string,
): ProbeVerdict {
  const langName = Object.entries(sg.Lang).find(([, value]) => value === lang)?.[0];
  if (langName === undefined) return "rejected";
  let napiPath: string;
  try {
    napiPath = createRequire(import.meta.url || __filename || process.cwd() + "/").resolve("@ast-grep/napi");
  } catch {
    return "rejected";
  }
  const probe = spawnSync(process.execPath, ["-e", PATTERN_PROBE_SCRIPT, napiPath], {
    input: JSON.stringify({ lang: langName, pattern, text: patternProbeText(pattern) }),
    stdio: ["pipe", "ignore", "ignore"],
    timeout: PATTERN_PROBE_TIMEOUT_MS,
    windowsHide: true,
  });
  if (probe.error !== undefined) return "inconclusive";
  if (probe.status === 0) return "accepted";
  if (probe.status === null && probe.signal !== "SIGABRT") return "inconclusive";
  return "rejected";
}

/**
 * Reject patterns that @ast-grep/napi would abort on before calling findAll().
 * A pattern with one top-level node and no parse error goes straight to findAll(). Any other pattern is
 * checked once per language in a child process and rejected unless that process exits cleanly.
 */
export function assertValidAstPattern(
  sg: typeof import("@ast-grep/napi"),
  lang: import("@ast-grep/napi").Lang,
  language: string,
  pattern: string,
): void {
  const root = sg.parse(lang, preProcessAstPattern(language, pattern)).root();
  // The empty node that ends the line is not a pattern node.
  const topLevel = root.children().filter((node) => node.text() !== "");
  if (!hasParseError(root) && topLevel.length === 1) return;

  const key = `${language}\n${pattern}`;
  let verdict = patternVerdicts.get(key);
  if (verdict === undefined) {
    verdict = patternRunsInChild(sg, lang, pattern);
    if (verdict !== "inconclusive") patternVerdicts.set(key, verdict);
  }
  if (verdict === "inconclusive") {
    throw new Error("Pattern check did not finish: the validation process could not start or timed out. Try again.");
  }
  if (verdict === "rejected") {
    throw new Error("Patterns must be valid AST nodes for the language");
  }
}

export interface AstToolDefinition<T extends z.ZodRawShape> {
  name: string;
  description: string;
  schema: T;
  handler: (
    args: z.infer<z.ZodObject<T>>,
    options?: AstToolRunOptions,
  ) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
}

/**
 * Supported languages for AST analysis
 * Maps to ast-grep language identifiers
 */
export const SUPPORTED_LANGUAGES: [string, ...string[]] = [
  "javascript",
  "typescript",
  "tsx",
  "python",
  "ruby",
  "go",
  "rust",
  "java",
  "kotlin",
  "swift",
  "c",
  "cpp",
  "csharp",
  "html",
  "css",
  "json",
  "yaml",
];

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

/**
 * Map file extensions to ast-grep language identifiers
 */
export const EXT_TO_LANG: Record<string, string> = {
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".py": "python",
  ".rb": "ruby",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".swift": "swift",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
};

export interface FilesForLanguageResult {
  /** The files found for the language, in walk order. */
  files: string[];
  /** True when the walk stopped at its limit before visiting every directory entry. */
  truncated: boolean;
}

/** A bound on a directory walk: it stops at the deadline (ms since the epoch) or after maxEntries entries. `seen` counts across calls that share the object. */
export interface WalkLimit {
  deadline: number;
  maxEntries: number;
  seen: number;
  /** Clock in milliseconds since the epoch; defaults to Date.now. */
  now?: () => number;
  /** Set when the walk stopped at the limit, so the listing is incomplete. */
  stopped?: boolean;
}

/**
 * Get files matching the language in a directory, bounded by `limit` (a deadline or entry count).
 */
export function getFilesForLanguage(
  dirPath: string,
  language: string,
  limit?: WalkLimit,
): FilesForLanguageResult {
  const listing = listFilesForLanguages(dirPath, [language], limit);
  return { files: listing.files.get(language) ?? [], truncated: listing.stopped };
}

/**
 * Get the files matching each language in a directory, in one walk. `limit` counts every entry
 * once, so the languages share it; when it stops the walk, `limit.stopped` is set and the listing is incomplete.
 */
export function getFilesForLanguages(
  dirPath: string,
  languages: readonly string[],
  limit?: WalkLimit,
): Map<string, string[]> {
  return listFilesForLanguages(dirPath, languages, limit).files;
}

interface LanguagesListing {
  files: Map<string, string[]>;
  stopped: boolean;
}

function listFilesForLanguages(
  dirPath: string,
  languages: readonly string[],
  limit?: WalkLimit,
): LanguagesListing {
  const files = new Map<string, string[]>(languages.map((lang) => [lang, []]));
  const langOf = new Map<string, string>();
  for (const [ext, lang] of Object.entries(EXT_TO_LANG)) {
    if (files.has(lang)) langOf.set(ext, lang);
  }

  // The walk stops at the limit: checked before each directory is read and before each entry.
  const limitReached = (): boolean => {
    if (limit && (limit.seen > limit.maxEntries || (limit.now?.() ?? Date.now()) > limit.deadline)) {
      limit.stopped = true;
      return true;
    }
    return false;
  };

  function walk(dir: string) {
    if (limitReached()) return;

    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (limit) limit.seen += 1;
        if (limitReached()) return;

        const fullPath = join(dir, entry.name);

        // Skip common non-source directories
        if (entry.isDirectory()) {
          if (
            ![
              "node_modules",
              ".git",
              "dist",
              "build",
              "__pycache__",
              ".venv",
              "venv",
            ].includes(entry.name)
          ) {
            walk(fullPath);
          }
        } else if (entry.isFile()) {
          const lang = langOf.get(extname(entry.name).toLowerCase());
          if (lang !== undefined) files.get(lang)?.push(fullPath);
        }
      }
    } catch {
      // Ignore permission errors
    }
  }

  const resolvedPath = resolve(dirPath);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(resolvedPath);
  } catch (err) {
    throw new Error(
      `Cannot access path "${resolvedPath}": ${(err as Error).message}`,
    );
  }

  if (stat.isFile()) {
    for (const lang of languages) files.set(lang, [resolvedPath]);
    return { files, stopped: false };
  }

  walk(resolvedPath);
  return { files, stopped: limit?.stopped === true };
}

/**
 * Describe the files a tool searched. When the time budget cut the walk or the
 * scan short, say so, so a "No matches found" result is not read as complete.
 */
function searchedFilesLine(
  scope: FilesForLanguageResult,
  searchedFiles: number,
  timeLimited: boolean,
  language: string,
  path: string,
): string {
  if (!timeLimited) {
    return `Searched ${searchedFiles} ${language} file(s) in ${path}`;
  }
  const count = scope.truncated
    ? `${searchedFiles}`
    : `${searchedFiles} of ${scope.files.length}`;
  return (
    `Searched ${count} ${language} file(s) in ${path} ` +
    `(time limit reached; results may be incomplete)\nNarrow "path" to search the rest.`
  );
}

/** Upper bound for the output of `git check-ignore`: one line per ignored file, and the walk bounds the file count. */
const CHECK_IGNORE_MAX_BUFFER = 256 * 1024 * 1024;

/**
 * The nearest directory at or above `dir` with a .git entry (a repository, submodule or worktree), or null outside git.
 */
function checkoutOf(dir: string, cache: Map<string, string | null>): string | null {
  const known = cache.get(dir);
  if (known !== undefined) return known;
  const parent = dirname(dir);
  const found = existsSync(join(dir, ".git"))
    ? dir
    : parent === dir
      ? null
      : checkoutOf(parent, cache);
  cache.set(dir, found);
  return found;
}

/**
 * Files a repo-wide rewrite leaves alone, each with its reason. Git cannot restore changes made in a nested checkout
 * (a submodule or another worktree below the searched directory), so those are excluded when the searched directory is
 * inside git. A searched directory outside git is a workspace: the repositories below it are rewritten. A file named as
 * the path is never excluded.
 */
function rewriteExcludedFiles(searchRoot: string, files: string[]): Map<string, string> {
  const excluded = new Map<string, string>();
  const root = resolve(searchRoot);
  if (statSync(root).isFile()) return excluded;

  const checkouts = new Map<string, string | null>();
  const inNestedCheckout = (dir: string): boolean =>
    dir !== root &&
    dir.startsWith(root + sep) &&
    (existsSync(join(dir, ".git")) || inNestedCheckout(dirname(dir)));
  const rootInGit = checkoutOf(root, checkouts) !== null;

  const candidates: string[] = [];
  for (const file of files) {
    if (rootInGit && inNestedCheckout(dirname(file))) {
      excluded.set(file, "inside a nested checkout");
    } else {
      candidates.push(file);
    }
  }

  // Each file is asked of the nearest checkout above it: its own repository's .gitignore decides.
  const byCheckout = new Map<string, string[]>();
  for (const file of candidates) {
    const repo = checkoutOf(dirname(file), checkouts);
    if (repo === null) continue;
    const group = byCheckout.get(repo);
    if (group) group.push(file);
    else byCheckout.set(repo, [file]);
  }

  for (const [repo, group] of byCheckout) {
    const relToFile = new Map(group.map((file): [string, string] => [relative(repo, file), file]));
    let ignored = "";
    try {
      ignored = execFileSync("git", ["check-ignore", "-z", "--stdin"], {
        cwd: repo,
        input: [...relToFile.keys()].join("\0"),
        encoding: "utf-8",
        maxBuffer: CHECK_IGNORE_MAX_BUFFER,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      // Exit 1 means no path is ignored. Any other failure means git gave no answer: the error stops the
      // rewrite before it writes a file.
      const { status, stderr } = error as { status?: number | null; stderr?: string };
      if (status !== 1) {
        throw new Error(
          `git check-ignore failed in ${repo} (exit ${status ?? "unknown"}): ${String(stderr ?? "").trim()}`,
        );
      }
    }
    for (const path of ignored.split("\0")) {
      const file = relToFile.get(path);
      if (file !== undefined) excluded.set(file, "ignored by git");
    }
  }
  return excluded;
}

/**
 * One `Skipped` line per excluded file, up to MAX_SHOWN_SKIPPED; the files after them are counted by reason.
 */
function skippedNoteLines(excluded: Map<string, string>): string[] {
  const entries = [...excluded];
  const lines = entries
    .slice(0, MAX_SHOWN_SKIPPED)
    .map(([file, reason]) => `Skipped ${file}: ${reason}`);
  const rest = entries.slice(MAX_SHOWN_SKIPPED);
  if (rest.length > 0) {
    const counts = new Map<string, number>();
    for (const [, reason] of rest) counts.set(reason, (counts.get(reason) ?? 0) + 1);
    const byReason = [...counts].map(([reason, count]) => `${count} ${reason}`).join(", ");
    lines.push(`... and ${rest.length} more skipped files: ${byReason}`);
  }
  return lines;
}

/**
 * Format the numbered source lines of a match, with context
 */
function formatMatchLines(
  startLine: number,
  endLine: number,
  context: number,
  fileContent: string,
): string {
  const lines = fileContent.split("\n");
  const contextStart = Math.max(0, startLine - context - 1);
  const contextEnd = Math.min(lines.length, endLine + context);

  const contextLines = lines.slice(contextStart, contextEnd);
  const numberedLines = contextLines.map((line, i) => {
    const lineNum = contextStart + i + 1;
    const isMatch = lineNum >= startLine && lineNum <= endLine;
    const prefix = isMatch ? ">" : " ";
    return `${prefix} ${lineNum.toString().padStart(4)}: ${line}`;
  });

  return numberedLines.join("\n");
}

/**
 * AST Grep Search Tool - Find code patterns using AST matching
 */
export const astGrepSearchTool: AstToolDefinition<{
  pattern: z.ZodString;
  language: z.ZodEnum<[string, ...string[]]>;
  path: z.ZodOptional<z.ZodString>;
  context: z.ZodOptional<z.ZodNumber>;
  maxResults: z.ZodOptional<z.ZodNumber>;
}> = {
  name: "ast_grep_search",
  description: `Search for code patterns using AST matching. More precise than text search.

Use meta-variables in patterns:
- $NAME - matches any single AST node (identifier, expression, etc.)
- $$$ARGS - matches multiple nodes (for function arguments, list items, etc.)

Examples:
- "function $NAME($$$ARGS)" - find all function declarations
- "console.log($MSG)" - find all console.log calls
- "if ($COND) { $$$BODY }" - find all if statements
- "$X === null" - find null equality checks
- "import $$$IMPORTS from '$MODULE'" - find imports

Stops after about 20 seconds and says so in the result.

Note: Patterns must be valid AST nodes for the language.`,
  schema: {
    pattern: z
      .string()
      .describe("AST pattern with meta-variables ($VAR, $$$VARS)"),
    language: z.enum(SUPPORTED_LANGUAGES).describe("Programming language"),
    path: z
      .string()
      .optional()
      .describe("Directory or file to search (default: current directory)"),
    context: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .describe("Lines of context around matches (default: 2)"),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Maximum results to return (default: 20)"),
  },
  handler: async (args, options = {}) => {
    const {
      pattern,
      language,
      path = ".",
      context = 2,
      maxResults = 20,
    } = args;

    try {
      const validatedPath = validateToolPath(path);

      const sg = await getSgModule();
      if (!sg) {
        return {
          content: [
            {
              type: "text" as const,
              text: `@ast-grep/napi is not available.\n${AST_GREP_RECOVERY_GUIDANCE}\nError: ${sgLoadError}`,
            },
          ],
        };
      }
      const now = options.now ?? Date.now;
      const budget = options.timeBudgetMs ?? AST_GREP_TIME_BUDGET_MS;
      const start = now();
      const deadline = start + budget;
      // The listing gets half the budget, so a slow walk still leaves time to search the files it found.
      const limit: WalkLimit = { deadline: start + budget / 2, maxEntries: Number.POSITIVE_INFINITY, seen: 0, now };
      const scope = getFilesForLanguage(validatedPath, language, limit);
      const { files } = scope;

      if (files.length === 0) {
        const text = scope.truncated
          ? `No ${language} files found in ${path}\n\n${searchedFilesLine(scope, 0, true, language, path)}`
          : `No ${language} files found in ${path}`;
        return {
          content: [
            {
              type: "text" as const,
              text,
            },
          ],
        };
      }
      const lang = toLangEnum(sg, language);
      assertValidAstPattern(sg, lang, language, pattern);

      const hits: { file: string; startLine: number; body: string }[] = [];
      let searchedFiles = 0;
      let timeLimited = false;

      for (const filePath of files) {
        if (hits.length >= maxResults) break;
        if (now() > deadline) {
          timeLimited = true;
          break;
        }
        searchedFiles += 1;
        if (searchedFiles % FILES_PER_YIELD === 0) {
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
        }

        let content: string;
        let root: import("@ast-grep/napi").SgNode;
        try {
          content = readFileSync(filePath, "utf-8");
          root = sg.parse(lang, content).root();
        } catch {
          // Skip files that fail to parse
          continue;
        }
        // Pattern errors are reported by the handler catch, not swallowed per file.
        const matches = root.findAll(pattern);

        for (const match of matches) {
          if (hits.length >= maxResults) break;

          const range = match.range();
          const startLine = range.start.line + 1;
          const endLine = range.end.line + 1;

          hits.push({
            file: filePath,
            startLine,
            body: formatMatchLines(startLine, endLine, context, content),
          });
        }
      }
      const timeLimitReached = scope.truncated || timeLimited;

      if (hits.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No matches found for pattern: ${pattern}\n\n${searchedFilesLine(scope, searchedFiles, timeLimitReached, language, path)}\n\nTip: Ensure the pattern is a valid AST node. For example:\n- Use "function $NAME" not just "$NAME"\n- Use "console.log($X)" not "console.log"`,
            },
          ],
        };
      }

      const header = `Found ${hits.length} match(es) in ${searchedFiles} file(s)\nPattern: ${pattern}\n\n`;
      const body = isGroupedOutputEnabled()
        ? formatGroupedFiles(hits, { root: groupedOutputRoot() })
        : hits
            .map((hit) => `${hit.file}:${hit.startLine}\n${hit.body}`)
            .join("\n\n---\n\n");
      const notices = [
        ...(timeLimitReached ? [searchedFilesLine(scope, searchedFiles, true, language, path)] : []),
        ...(hits.length >= maxResults
          ? [
              `Showing the first ${hits.length} match(es) (result limit reached; more matches may exist — raise maxResults or narrow "path")`,
            ]
          : []),
      ].join("\n\n");
      return {
        content: [
          {
            type: "text" as const,
            text: header + body + (notices ? `\n\n${notices}` : ""),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error in AST search: ${error instanceof Error ? error.message : String(error)}\n\nCommon issues:\n- Pattern must be a complete AST node\n- Language must match file type\n- Check that @ast-grep/napi is installed`,
          },
        ],
      };
    }
  },
};

/**
 * AST Grep Replace Tool - Replace code patterns using AST matching
 */
export const astGrepReplaceTool: AstToolDefinition<{
  pattern: z.ZodString;
  replacement: z.ZodString;
  language: z.ZodEnum<[string, ...string[]]>;
  path: z.ZodOptional<z.ZodString>;
  dryRun: z.ZodOptional<z.ZodBoolean>;
}> = {
  name: "ast_grep_replace",
  description: `Replace code patterns using AST matching. Preserves matched content via meta-variables.

Use meta-variables in both pattern and replacement:
- $NAME in pattern captures a node, use $NAME in replacement to insert it
- $$$ARGS captures multiple nodes

Examples:
- Pattern: "console.log($MSG)" → Replacement: "logger.info($MSG)"
- Pattern: "var $NAME = $VALUE;" → Replacement: "let $NAME = $VALUE;"
- Pattern: "$OBJ.forEach(($ITEM) => { $$$BODY })" → Replacement: "for (const $ITEM of $OBJ) { $$$BODY }"

Stops after about 20 seconds. A stopped apply (dryRun=false) that found at least one match reports PARTIALLY APPLIED and how many files it left unchanged.

IMPORTANT: dryRun=true (default) only previews changes. Set dryRun=false to apply.`,
  schema: {
    pattern: z.string().describe("Pattern to match"),
    replacement: z
      .string()
      .describe("Replacement pattern (use same meta-variables)"),
    language: z.enum(SUPPORTED_LANGUAGES).describe("Programming language"),
    path: z
      .string()
      .optional()
      .describe("Directory or file to search (default: current directory)"),
    dryRun: z
      .boolean()
      .optional()
      .describe("Preview only, don't apply changes (default: true)"),
  },
  handler: async (args, options = {}) => {
    const { pattern, replacement, language, path = ".", dryRun = true } = args;

    try {
      const validatedPath = validateToolPath(path);

      const sg = await getSgModule();
      if (!sg) {
        return {
          content: [
            {
              type: "text" as const,
              text: `@ast-grep/napi is not available.\n${AST_GREP_RECOVERY_GUIDANCE}\nError: ${sgLoadError}`,
            },
          ],
        };
      }
      const now = options.now ?? Date.now;
      const budget = options.timeBudgetMs ?? AST_GREP_TIME_BUDGET_MS;
      const start = now();
      const deadline = start + budget;
      // The listing gets half the budget, so a slow walk still leaves time to search the files it found.
      const limit: WalkLimit = { deadline: start + budget / 2, maxEntries: Number.POSITIVE_INFINITY, seen: 0, now };
      const scope = getFilesForLanguage(validatedPath, language, limit);
      const { files } = scope;

      if (files.length === 0) {
        const text = scope.truncated
          ? `No ${language} files found in ${path}\n\n${searchedFilesLine(scope, 0, true, language, path)}`
          : `No ${language} files found in ${path}`;
        return {
          content: [
            {
              type: "text" as const,
              text,
            },
          ],
        };
      }
      const lang = toLangEnum(sg, language);
      assertValidAstPattern(sg, lang, language, pattern);
      // getMultipleMatches() also returns no nodes for a name that the pattern
      // does not capture with $$$; such a $$$NAME keeps the getMatch() lookup.
      // A meta-variable is a whole node, so the $$$USD in price$$$USD is not one.
      const multiCaptureNames = new Set(
        Array.from(
          pattern.matchAll(/(?<![\w$])\$\$\$([A-Z_][A-Z0-9_]*)(?![\w$])/g),
          (m) => m[1],
        ),
      );

      const changes: {
        file: string;
        before: string;
        after: string;
        line: number;
      }[] = [];
      let totalReplacements = 0;
      let searchedFiles = 0;
      let timeLimited = false;
      const failed: { file: string; message: string }[] = [];
      const unchanged: { file: string; message: string }[] = [];
      const fallbackFiles: string[] = [];
      const excluded = rewriteExcludedFiles(validatedPath, files);
      const searched = files.filter((file) => !excluded.has(file));

      for (const filePath of searched) {
        if (now() > deadline) {
          timeLimited = true;
          break;
        }
        searchedFiles += 1;
        if (searchedFiles % FILES_PER_YIELD === 0) {
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
        }
        try {
          // Read through a descriptor: the identity and mtime taken here are what the
          // write checks the file against.
          const fd = openSync(filePath, "r");
          let bytes: Buffer;
          let snapshot: UserFileSnapshot;
          try {
            const stats = fstatSync(fd, { bigint: true });
            snapshot = { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
            bytes = readFileSync(fd);
          } finally {
            closeSync(fd);
          }
          // Text that is not UTF-8 (cp1250, latin-1) cannot be written back as UTF-8 without losing bytes. It is searched
          // as decoded with replacement characters; a match is reported and the file is left unchanged.
          // ignoreBOM keeps a byte order mark in the text, as readFileSync did.
          let utf8 = true;
          let content: string;
          try {
            content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
          } catch {
            utf8 = false;
            content = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
          }
          const root = sg.parse(lang, content).root();
          const matches = root.findAll(pattern);

          if (matches.length === 0) continue;
          if (!utf8) {
            unchanged.push({ file: filePath, message: "not valid UTF-8" });
            continue;
          }

          // Collect all edits for this file
          const edits: {
            start: number;
            end: number;
            replacement: string;
            line: number;
            before: string;
          }[] = [];

          for (const match of matches) {
            const range = match.range();
            const startOffset = range.start.index;
            const endOffset = range.end.index;

            // Build replacement by substituting meta-variables
            let finalReplacement = replacement;
            const matchedText = match.text();

            try {
              // One pass with a function replacer: captured code is inserted
              // as written ($&, $' and the like), is not scanned again, and
              // $A does not replace the start of $AB. A capture of the pattern
              // is inserted wherever the replacement names it, also next to
              // another one ($$$THEN$$$ELSE).
              finalReplacement = replacement.replace(
                /\$\$\$([A-Z_][A-Z0-9_]*)|\$\$?([A-Z_][A-Z0-9_]*)/g,
                (metaVar: string, multiName: string | undefined, singleName: string) => {
                  if (multiName !== undefined && multiCaptureNames.has(multiName)) {
                    // getMatch() returns null for a $$$ capture: insert the
                    // source from its first node to its last, or nothing.
                    const nodes = match.getMultipleMatches(multiName);
                    if (nodes.length === 0) return "";
                    return content.slice(
                      nodes[0].range().start.index,
                      nodes[nodes.length - 1].range().end.index,
                    );
                  }
                  return match.getMatch(multiName ?? singleName)?.text() ?? metaVar;
                },
              );
            } catch {
              // If meta-variable extraction fails, use pattern as-is
            }

            edits.push({
              start: startOffset,
              end: endOffset,
              replacement: finalReplacement,
              line: range.start.line + 1,
              before: matchedText,
            });
          }

          // findAll() also returns the matches inside a match (foo(1) in
          // foo(foo(1))), and their edits would change code that the outer
          // edit replaces. Keep the outer one, as ast-grep's rewrite does: an
          // edit that starts inside a kept edit is dropped. findAll() lists an
          // outer match first and the sort is stable, so in a + b + c the
          // outer sum is kept although a + b starts at the same place.
          edits.sort((a, b) => a.start - b.start);
          let keptEnd = 0;
          const keptEdits = edits.filter((edit) => {
            if (edit.start < keptEnd) return false;
            keptEnd = edit.end;
            return true;
          });

          // Apply the kept edits from end to start
          let newContent = content;
          const fileChanges: {
            file: string;
            before: string;
            after: string;
            line: number;
          }[] = [];
          for (const edit of keptEdits.reverse()) {
            const before = newContent.slice(edit.start, edit.end);
            newContent =
              newContent.slice(0, edit.start) +
              edit.replacement +
              newContent.slice(edit.end);

            fileChanges.push({
              file: filePath,
              before,
              after: edit.replacement,
              line: edit.line,
            });
          }

          if (!dryRun && edits.length > 0) {
            try {
              // The path restriction applies to the resolved target, checked right before the write.
              validateToolPath(safeRealpath(filePath, { strict: true }));
              if (atomicReplaceUserFileSync(filePath, newContent, snapshot).fallback) {
                fallbackFiles.push(filePath);
              }
            } catch (error) {
              // A write failure is reported, not counted as a replacement.
              failed.push({
                file: filePath,
                message: error instanceof Error ? error.message : String(error),
              });
              continue;
            }
          }

          changes.push(...fileChanges.slice(0, MAX_SHOWN_CHANGES - changes.length));
          totalReplacements += fileChanges.length;
        } catch {
          // Skip files that fail to parse
        }
      }

      // Files left out of the search, each with its reason. They are not counted as searched.
      const skippedNotes = skippedNoteLines(excluded);

      const timeLimitReached = scope.truncated || timeLimited;
      if (changes.length === 0 && failed.length === 0 && unchanged.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `No matches found for pattern: ${pattern}\n\n${searchedFilesLine(scope, searchedFiles, timeLimitReached, language, path)}` +
                (skippedNotes.length > 0 ? `\n${skippedNotes.join("\n")}` : ""),
            },
          ],
        };
      }

      const appliedMode = timeLimitReached ? "PARTIALLY APPLIED" : "CHANGES APPLIED";
      const mode = dryRun ? "DRY RUN (no changes applied)" : appliedMode;
      const header = `${mode}\n\nFound ${totalReplacements} replacement(s) in ${searchedFiles} file(s)\nPattern: ${pattern}\nReplacement: ${replacement}\n\n`;

      const shownChanges = changes;
      const changeList = isGroupedOutputEnabled()
        ? formatGroupedFiles(
            shownChanges.map((c) => ({
              file: c.file,
              body: `${c.line}:\n  - ${c.before}\n  + ${c.after}`,
            })),
            { root: groupedOutputRoot() },
          )
        : shownChanges
            .map((c) => `${c.file}:${c.line}\n  - ${c.before}\n  + ${c.after}`)
            .join("\n\n");

      const footer =
        totalReplacements > changes.length
          ? `\n\n... and ${totalReplacements - changes.length} more changes`
          : "";

      // An apply that the budget stopped leaves the files the scan did not reach unchanged. The scan reached a file when it
      // searched it, match or not. A listing cut short has no known total, so the count is given only for the listed files.
      const unreached: string[] = [];
      if (!dryRun && timeLimitReached) {
        const notReached = searched.length - searchedFiles;
        if (notReached > 0) {
          unreached.push(
            scope.truncated
              ? `Left unchanged ${notReached} listed file(s) the time limit did not reach.`
              : `Left unchanged ${notReached} of ${searched.length} file(s) in ${path}: the time limit did not reach them.`,
          );
        }
        if (scope.truncated) {
          unreached.push("The listing was cut short, so the files it did not list were left unchanged too; their number is unknown.");
        }
      }

      const notices = [
        ...(timeLimitReached ? [searchedFilesLine(scope, searchedFiles, true, language, path)] : []),
        ...unreached,
        ...fallbackFiles.map((file) => `Written in place (rename refused): ${file}`),
        ...failed.map((f) => `Failed to write ${f.file}: ${f.message}`),
        ...unchanged.map((f) => `Left unchanged ${f.file}: ${f.message}`),
        ...skippedNotes,
      ].join("\n");

      return {
        content: [
          {
            type: "text" as const,
            text:
              header +
              changeList +
              footer +
              (notices ? `\n\n${notices}` : "") +
              (dryRun ? "\n\nTo apply changes, run with dryRun: false" : ""),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error in AST replace: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
      };
    }
  },
};

/**
 * Get all AST tool definitions
 */
export const astTools = [astGrepSearchTool, astGrepReplaceTool];
