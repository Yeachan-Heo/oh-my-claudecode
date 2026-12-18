/**
 * MCP tool `oc_path`: resolve, find, set and validate one value in a JSON or JSONC file by its oc:// address.
 * Registered in the opt-in `path` group (OMC_ENABLE_TOOLS=path). Reads and writes stay inside the project root when
 * tool paths are restricted (validateToolPath), and a write goes through the atomic user-file replace.
 */

import { z } from "zod";
import { closeSync, fstatSync, openSync, readFileSync } from "fs";
import { resolve } from "path";
import { atomicReplaceUserFileSync, type UserFileSnapshot } from "../lib/atomic-write.js";
import { safeRealpath } from "../lib/safe-realpath.js";
import { validateToolPath } from "./ast-tools.js";
import { parseJsonc } from "./oc-path/jsonc/parse.js";
import { findOcPaths } from "./oc-path/find.js";
import { formatOcPath, parseOcPath } from "./oc-path/oc-path.js";
import { unifiedDiff } from "./oc-path/unified-diff.js";
import { REDACTED_SENTINEL } from "./oc-path/sentinel.js";
import { resolveOcPath, setOcPath, type OcAst } from "./oc-path/universal.js";

const ACTIONS = ["resolve", "find", "set", "validate"] as const;
const JSON_FILE_RE = /\.jsonc?$/i;
/** The find result is capped at this many bytes; the rest is counted, not listed. */
const FIND_OUTPUT_MAX_BYTES = 4000;

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function text(message: string): ToolResult {
  return { content: [{ type: "text", text: message }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

interface LoadedFile {
  readonly filePath: string;
  readonly raw: string;
  readonly snapshot: UserFileSnapshot;
  readonly ast: OcAst;
}

/** Reads the file through a descriptor, so the identity taken here is what a later write checks the file against. */
function loadJsonFile(file: string, addressFile: string): LoadedFile {
  const filePath = resolve(file);
  validateToolPath(safeRealpath(filePath, { strict: true }));
  const fd = openSync(filePath, "r");
  let raw: string;
  let snapshot: UserFileSnapshot;
  try {
    const stats = fstatSync(fd, { bigint: true });
    snapshot = { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
    raw = readFileSync(fd, "utf-8");
  } finally {
    closeSync(fd);
  }
  const ast = parseJsonc(raw);
  if (ast.oversizedInputBytes !== undefined) {
    throw new Error(`${addressFile} is too large to edit (${ast.oversizedInputBytes} bytes)`);
  }
  if (ast.root === null) {
    throw new Error(`${addressFile} is not valid JSON or JSONC`);
  }
  return { filePath, raw, snapshot, ast };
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

function findOutput(
  ast: OcAst,
  pattern: ReturnType<typeof parseOcPath>,
  addressFile: string,
): string {
  const matches = findOcPaths(ast, pattern);
  const lines: string[] = [];
  let bytes = 0;
  let shown = 0;
  for (const m of matches) {
    const line = `line ${m.match.kind === "root" ? 1 : m.match.line}: ${formatOcPath(m.path)}`;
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

export const ocPathTool = {
  name: "oc_path",
  description:
    "Read or edit one value in a JSON or JSONC file by oc:// address (oc://FILE/section/item/field). " +
    "Actions: resolve (the value at the address), find (every match of a pattern with *, **, {a,b}, [key=value] or $first/$last), " +
    "set (replace the value; dryRun returns the unified diff without writing; a value carrying the masking marker is refused), " +
    "validate (the file parses). Only .json and .jsonc files, and only inside the project root when tool paths are restricted.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  schema: {
    action: z.enum(ACTIONS).describe("resolve, find, set or validate"),
    address: z.string().max(4096).describe("oc:// address, for example oc://config.jsonc/plugins/github/enabled"),
    value: z.string().optional().describe("set: the new value as text; coerced to the type of the existing value"),
    dryRun: z.boolean().optional().describe("set: return the unified diff and leave the file unchanged"),
  },
  handler: async (args: unknown): Promise<ToolResult> => {
    const input = (args ?? {}) as { action?: string; address?: string; value?: string; dryRun?: boolean };
    if (typeof input.action !== "string" || !(ACTIONS as readonly string[]).includes(input.action)) {
      return fail(`action: one of ${ACTIONS.join(", ")}.`);
    }
    if (typeof input.address !== "string") {
      return fail("address: an oc:// address string.");
    }
    try {
      const pattern = parseOcPath(input.address);
      if (!JSON_FILE_RE.test(pattern.file)) {
        return fail(`${pattern.file}: only .json and .jsonc files are supported.`);
      }
      const loaded = loadJsonFile(pattern.file, pattern.file);

      if (input.action === "validate") {
        return text(`${pattern.file} is valid JSON or JSONC.`);
      }
      if (input.action === "find") {
        return text(findOutput(loaded.ast, pattern, pattern.file));
      }
      if (input.action === "resolve") {
        const match = resolveOcPath(loaded.ast, pattern);
        return match === null ? fail(`${input.address}: not found.`) : text(describeMatch(match));
      }

      if (typeof input.value !== "string") {
        return fail("set: value is required.");
      }
      const edited = setOcPath(loaded.ast, pattern, input.value);
      const diff = unifiedDiff(pattern.file, loaded.raw, edited.raw);
      if (input.dryRun === true) {
        return text(diff === "" ? "no change" : diff);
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
  },
};
