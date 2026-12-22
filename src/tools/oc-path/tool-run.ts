/**
 * The work of the `oc_path` tool: load a file, then validate, find, resolve or set one value. oc-path-tools.ts imports
 * this module on the first call, so the parsers and their dependencies (yaml, markdown-it, jsonc-parser) load only when
 * the path group is used.
 */

import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "fs";
import { resolve } from "path";
import { atomicReplaceUserFileSync, type UserFileSnapshot } from "../../lib/atomic-write.js";
import { safeRealpath } from "../../lib/safe-realpath.js";
import { validateToolPath } from "../ast-tools.js";
import { inferKind } from "./dispatch.js";
import { findOcPaths } from "./find.js";
import { parseJsonc, MAX_JSONC_INPUT_BYTES } from "./jsonc/parse.js";
import { parseJsonl } from "./jsonl/parse.js";
import { formatOcPath, parseOcPath } from "./oc-path.js";
import { parseMd } from "./parse.js";
import { REDACTED_SENTINEL } from "./sentinel.js";
import { unifiedDiff } from "./unified-diff.js";
import { resolveOcPath, setOcPath, type OcAst } from "./universal.js";
import { parseYaml } from "./yaml/parse.js";

/** The find result is capped at this many bytes; the rest is counted, not listed. */
const FIND_OUTPUT_MAX_BYTES = 4000;
/** A resolved value and a dry-run diff are capped at this many bytes; the rest is counted, not listed. */
const TEXT_OUTPUT_MAX_BYTES = 16_000;

export interface OcPathInput {
  readonly action: "resolve" | "find" | "set" | "validate";
  readonly address: string;
  readonly value?: string;
  readonly dryRun?: boolean;
  readonly valueJson?: boolean;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function text(message: string): ToolResult {
  return { content: [{ type: "text", text: message }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Cuts a long output to TEXT_OUTPUT_MAX_BYTES of UTF-8 and says how many bytes were left out. */
function capOutput(message: string): string {
  const bytes = Buffer.from(message, "utf8");
  if (bytes.length <= TEXT_OUTPUT_MAX_BYTES) {
    return message;
  }
  const kept = bytes.subarray(0, TEXT_OUTPUT_MAX_BYTES).toString("utf8");
  return `${kept}\n... ${bytes.length - TEXT_OUTPUT_MAX_BYTES} more bytes omitted`;
}

/** Strict decoder: a byte sequence that is not UTF-8 is refused, never replaced, so a write cannot alter it. The BOM is kept in the text. */
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface LoadedFile {
  readonly filePath: string;
  readonly raw: string;
  readonly snapshot: UserFileSnapshot;
  readonly ast: OcAst;
}

/**
 * Reads the file through a descriptor, so the identity taken here is what a later write checks the file against.
 * O_NONBLOCK keeps a FIFO from blocking the open; the regular-file check then refuses it. The size is checked before the read.
 */
function loadFile(file: string, kind: "jsonc" | "jsonl" | "yaml" | "md"): LoadedFile {
  const filePath = resolve(file);
  validateToolPath(safeRealpath(filePath, { strict: true }));
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  let raw: string;
  let snapshot: UserFileSnapshot;
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile()) {
      throw new Error(`${file} is not a regular file`);
    }
    if (stats.size > BigInt(MAX_JSONC_INPUT_BYTES)) {
      throw new Error(`${file} is too large to edit (${stats.size} bytes)`);
    }
    snapshot = { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
    raw = decodeUtf8(readFileSync(fd), file);
  } finally {
    closeSync(fd);
  }
  if (kind === "jsonl") {
    return { filePath, raw, snapshot, ast: parseJsonl(raw) };
  }
  if (kind === "yaml") {
    return { filePath, raw, snapshot, ast: parseYaml(raw) };
  }
  if (kind === "md") {
    return { filePath, raw, snapshot, ast: parseMd(raw) };
  }
  const ast = parseJsonc(raw);
  if (ast.root === null) {
    throw new Error(`${file} is not valid JSON or JSONC`);
  }
  return { filePath, raw, snapshot, ast };
}

function decodeUtf8(bytes: Buffer, file: string): string {
  try {
    return UTF8_STRICT.decode(bytes);
  } catch {
    throw new Error(`${file} is not valid UTF-8; it is left unchanged.`);
  }
}

/** validate: a JSON or JSONC file must parse with nothing after its root value; a JSONL file must have no line that is not exactly one JSON value; a YAML file must have no parse error. */
function validateFile(ast: OcAst, file: string): ToolResult {
  if (ast.kind === "md") {
    return text(`${file} is valid Markdown.`);
  }
  if (ast.kind === "yaml") {
    const [first] = ast.doc.errors;
    return first === undefined ? text(`${file} is valid YAML.`) : fail(`${file}: ${first.message}`);
  }
  if (ast.kind === "jsonl") {
    const bad = ast.lines.find((line) => line.kind === "malformed");
    if (bad !== undefined) {
      return fail(`${file}: line ${bad.line} is not valid JSON.`);
    }
    const tail = ast.lines.find((line) => line.kind === "value" && line.trailingInput === true);
    return tail === undefined
      ? text(`${file} is valid JSONL.`)
      : fail(`${file}: line ${tail.line} has content after its JSON value.`);
  }
  if (ast.trailingInput === true) {
    return fail(`${file}: content follows the root JSON value.`);
  }
  return text(`${file} is valid JSON or JSONC.`);
}

function describeMatch(match: NonNullable<ReturnType<typeof resolveOcPath>>): string {
  if (match.kind === "leaf") {
    // A stored masked value shows the masking marker as [REDACTED] (the marker itself is refused on write).
    return match.valueText.split(REDACTED_SENTINEL).join("[REDACTED]");
  }
  if (match.kind === "root") {
    return "root";
  }
  if (match.kind === "node") {
    return `${match.descriptor} (line ${match.line})`;
  }
  return `insertion point in ${match.container} (line ${match.line})`;
}

function findOutput(ast: OcAst, pattern: ReturnType<typeof parseOcPath>, addressFile: string): string {
  const matches = findOcPaths(ast, pattern);
  const lines: string[] = [];
  let bytes = 0;
  let shown = 0;
  for (const m of matches) {
    const line = `line ${m.match.kind === "root" ? 1 : m.match.line}: ${formatOcPath(m.path, { forRead: true })}`;
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + size > FIND_OUTPUT_MAX_BYTES - 80) {
      break;
    }
    lines.push(line);
    bytes += size;
    shown += 1;
  }
  const omitted = matches.length - shown;
  if (omitted > 0) {
    lines.push(`${omitted} more matches omitted (${matches.length} in ${addressFile})`);
  }
  return lines.length === 0 ? `no matches in ${addressFile}` : lines.join("\n");
}

/** Runs one action of the tool. The caller has checked the action and address types. */
export function runOcPath(input: OcPathInput): ToolResult {
  try {
    const pattern = parseOcPath(input.address);
    const kind = inferKind(pattern.file);
    if (kind === null) {
      return fail(`${pattern.file}: only .json, .jsonc, .jsonl, .ndjson, .yaml, .yml and .md files are supported.`);
    }
    const loaded = loadFile(pattern.file, kind);

    if (input.action === "validate") {
      return validateFile(loaded.ast, pattern.file);
    }
    if (input.action === "find") {
      return text(findOutput(loaded.ast, pattern, pattern.file));
    }
    if (input.action === "resolve") {
      const match = resolveOcPath(loaded.ast, pattern);
      return match === null ? fail(`${input.address}: not found.`) : text(capOutput(describeMatch(match)));
    }

    if (typeof input.value !== "string") {
      return fail("set: value is required.");
    }
    const edited = setOcPath(loaded.ast, pattern, input.value, { valueJson: input.valueJson === true });
    const diff = unifiedDiff(pattern.file, loaded.raw, edited.raw);
    if (input.dryRun === true) {
      return text(diff === "" ? "no change" : capOutput(diff));
    }
    if (diff === "") {
      return text("no change");
    }
    validateToolPath(safeRealpath(loaded.filePath, { strict: true }));
    atomicReplaceUserFileSync(loaded.filePath, edited.raw, loaded.snapshot);
    return text(`updated ${pattern.file}`);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
