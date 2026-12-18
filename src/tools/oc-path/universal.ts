/**
 * Resolve and set an oc:// address on a parsed file. Ported from openclaw extensions/oc-path/src/oc-path/universal.ts
 * (MIT License): the JSON, JSONC and JSONL branches.
 */

import { OcPathEditError } from "./edit-error.js";
import type { JsoncAst, JsoncEntry, JsoncValue } from "./jsonc/ast.js";
import { insertJsoncOcPath, setJsoncOcPath } from "./jsonc/edit.js";
import { resolveJsoncOcPath } from "./jsonc/resolve.js";
import type { JsonlAst } from "./jsonl/ast.js";
import { appendJsonlOcPath as appendJsonlLine, setJsonlOcPath } from "./jsonl/edit.js";
import { resolveJsonlOcPath } from "./jsonl/resolve.js";
import type { OcPath } from "./oc-path.js";
import { isPattern, OcPathError, splitOcPathSlots } from "./oc-path.js";

export type OcAst = JsoncAst | JsonlAst;

export type OcMatch =
  | { readonly kind: "root"; readonly ast: OcAst; readonly line: number }
  | {
      readonly kind: "leaf";
      readonly valueText: string;
      readonly leafType: LeafType;
      readonly line: number;
    }
  | { readonly kind: "node"; readonly descriptor: NodeDescriptor; readonly line: number }
  | { readonly kind: "insertion-point"; readonly container: ContainerKind; readonly line: number };

type InsertionMatch = Extract<OcMatch, { kind: "insertion-point" }>;

type LeafType = "string" | "number" | "boolean" | "null";

type NodeDescriptor = "jsonc-object" | "jsonc-array" | "jsonl-line";

type ContainerKind = "jsonc-object" | "jsonc-array" | "jsonl-file";

interface InsertionInfo {
  readonly parentPath: OcPath;
  readonly marker: "+" | { kind: "keyed"; key: string } | { kind: "indexed"; index: number };
}

function detectInsertion(path: OcPath, kind: OcAst["kind"]): InsertionInfo | null {
  const slot = path.field !== undefined ? "field" : path.item !== undefined ? "item" : "section";
  const raw = path[slot];
  const segments: (string | undefined)[] =
    kind === "jsonc" && !raw?.startsWith("+") ? splitOcPathSlots(raw) : [raw];
  const value = segments.pop();
  if (!value?.startsWith("+")) {
    return null;
  }

  const rest = value.slice(1);
  const marker: InsertionInfo["marker"] =
    rest.length === 0
      ? "+"
      : /^\d+$/.test(rest)
        ? { kind: "indexed", index: Number(rest) }
        : { kind: "keyed", key: rest };

  const parentPath: OcPath = {
    file: path.file,
    ...(slot !== "section" && path.section !== undefined ? { section: path.section } : {}),
    ...(slot !== "item" && path.item !== undefined ? { item: path.item } : {}),
    ...(slot !== "field" && path.field !== undefined ? { field: path.field } : {}),
    ...(segments.length > 0 ? { [slot]: segments.join(".") } : {}),
    ...(path.session !== undefined ? { session: path.session } : {}),
  };
  return { parentPath, marker };
}

export function resolveOcPath(ast: OcAst, path: OcPath): OcMatch | null {
  if (isPattern(path)) {
    throw new OcPathError(
      `resolveOcPath received a wildcard pattern; use findOcPaths instead`,
      "OC_PATH_WILDCARD_IN_RESOLVE",
    );
  }
  const insertion = detectInsertion(path, ast.kind);
  if (insertion !== null) {
    if (ast.kind === "jsonc") {
      return resolveJsoncInsertion(ast, insertion);
    }
    if (insertion.parentPath.section !== undefined) {
      return null;
    }
    const lastLine = ast.lines.at(-1)?.line ?? 0;
    return { kind: "insertion-point", container: "jsonl-file", line: lastLine + 1 };
  }

  if (ast.kind === "jsonc") {
    const m = resolveJsoncOcPath(ast, path);
    if (m === null || m.kind === "root") {
      return resolveUniversalRoot(ast, m);
    }
    if (m.kind === "object-entry") {
      return jsoncValueToMatch(m.node.value, m.node.line);
    }
    return jsoncValueToMatch(m.node, m.node.line ?? 1);
  }
  const m = resolveJsonlOcPath(ast, path);
  if (m === null || m.kind === "root") {
    return resolveUniversalRoot(ast, m);
  }
  if (m.kind === "line") {
    return { kind: "node", descriptor: "jsonl-line", line: m.node.line };
  }
  if (m.kind === "object-entry") {
    return jsoncValueToMatch(m.node.value, m.line);
  }
  return jsoncValueToMatch(m.node, m.line);
}

function resolveUniversalRoot(ast: OcAst, match: { kind: "root" } | null): OcMatch | null {
  return match === null ? null : { kind: "root", ast, line: 1 };
}

function jsoncValueToMatch(value: JsoncValue, line: number): OcMatch {
  if (value.kind === "object" || value.kind === "array") {
    return { kind: "node", descriptor: `jsonc-${value.kind}`, line };
  }
  return {
    kind: "leaf",
    valueText: value.kind === "null" ? "null" : String(value.value),
    leafType: value.kind,
    line,
  };
}

function resolveJsoncInsertion(ast: JsoncAst, info: InsertionInfo): InsertionMatch | null {
  const m = resolveJsoncOcPath(ast, info.parentPath);
  if (m === null) {
    return null;
  }
  let containerNode: JsoncValue;
  if (m.kind === "root") {
    if (ast.root === null) {
      return null;
    }
    containerNode = ast.root;
  } else if (m.kind === "object-entry") {
    containerNode = m.node.value;
  } else {
    containerNode = m.node;
  }
  const line = containerNode.line ?? 1;
  if (containerNode.kind === "object" || containerNode.kind === "array") {
    return { kind: "insertion-point", container: `jsonc-${containerNode.kind}`, line };
  }
  return null;
}

export function setOcPath(ast: OcAst, path: OcPath, value: string): OcAst {
  if (isPattern(path)) {
    throw new OcPathEditError(
      "wildcard-not-allowed",
      "setOcPath requires a concrete path; use findOcPaths to enumerate matches first",
    );
  }
  const insertion = detectInsertion(path, ast.kind);
  if (insertion !== null) {
    if (ast.kind === "jsonc") {
      return setJsoncInsertion(ast, insertion, value);
    }
    if (insertion.parentPath.section !== undefined || insertion.marker !== "+") {
      throw new OcPathEditError(
        "not-writable",
        "jsonl insertion only supports oc://FILE/+ append",
      );
    }
    const parsed = parseJsonInput(value, "jsonl line append");
    return appendJsonlLine(ast, parsed);
  }
  return setStructuredLeaf(ast, path, value);
}

function setJsoncInsertion(ast: JsoncAst, info: InsertionInfo, value: string): OcAst {
  const containerMatch = resolveJsoncInsertion(ast, info);
  if (containerMatch === null) {
    throw new OcPathEditError("unresolved");
  }

  const parsed = parseJsonInput(value, "jsonc insertion");
  if (containerMatch.container === "jsonc-array") {
    if (typeof info.marker === "object" && info.marker.kind === "keyed") {
      throw new OcPathEditError("type-mismatch", "cannot insert by key into array");
    }
    const index = info.marker === "+" ? -1 : info.marker.index;
    return insertJsoncOcPath(ast, info.parentPath, index, parsed);
  }

  if (typeof info.marker !== "object" || info.marker.kind !== "keyed") {
    throw new OcPathEditError("type-mismatch", "jsonc object insertion requires +key");
  }
  return insertJsoncOcPath(ast, info.parentPath, info.marker.key, parsed);
}

function setStructuredLeaf(ast: JsoncAst | JsonlAst, path: OcPath, value: string): OcAst {
  const existing =
    ast.kind === "jsonc" ? resolveJsoncOcPath(ast, path) : resolveJsonlOcPath(ast, path);
  if (existing === null) {
    throw new OcPathEditError("unresolved");
  }
  if (existing.kind === "root") {
    throw new OcPathEditError("not-writable", "root replacement is not supported via setOcPath");
  }
  const set = (replacement: JsoncValue): OcAst =>
    ast.kind === "jsonc"
      ? setJsoncOcPath(ast, path, replacement)
      : setJsonlOcPath(ast, path, replacement);
  if (existing.kind === "line") {
    return set(parseJsonInput(value, "line replacement"));
  }
  const leafValue = existing.kind === "object-entry" ? existing.node.value : existing.node;
  const coerced = coerceJsoncLeaf(value, leafValue);
  if (coerced === null) {
    throw new OcPathEditError("parse-error", `cannot coerce "${value}" to ${leafValue.kind}`);
  }
  return set(coerced);
}

function coerceJsoncLeaf(valueText: string, existing: JsoncValue): JsoncValue | null {
  const lineExt = existing.line !== undefined ? { line: existing.line } : {};
  if (existing.kind === "string") {
    return { kind: "string", value: valueText, ...lineExt };
  }
  if (existing.kind === "number") {
    const n = valueText.trim() === "" ? Number.NaN : Number(valueText);
    return Number.isFinite(n) ? { kind: "number", value: n, ...lineExt } : null;
  }
  if (existing.kind === "boolean") {
    if (valueText === "true") {
      return { kind: "boolean", value: true, ...lineExt };
    }
    if (valueText === "false") {
      return { kind: "boolean", value: false, ...lineExt };
    }
    return null;
  }
  if (existing.kind === "null") {
    return valueText === "null" ? { kind: "null", ...lineExt } : null;
  }
  return null;
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parseJsonInput(value: string, operation: string): JsoncValue {
  const parsed = tryParseJson(value);
  if (parsed === undefined) {
    throw new OcPathEditError("parse-error", `${operation} requires JSON value`);
  }
  const node = jsonToJsoncValue(parsed);
  if (node === null) {
    throw new OcPathEditError("parse-error", `${operation} requires finite JSON value`);
  }
  return node;
}

function jsonToJsoncValue(v: unknown): JsoncValue | null {
  if (v === null) {
    return { kind: "null" };
  }
  if (typeof v === "string") {
    return { kind: "string", value: v };
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) {
      return null;
    }
    return { kind: "number", value: v };
  }
  if (typeof v === "boolean") {
    return { kind: "boolean", value: v };
  }
  if (Array.isArray(v)) {
    const items = v.map(jsonToJsoncValue);
    if (items.some((item) => item === null)) {
      return null;
    }
    return { kind: "array", items: items as JsoncValue[] };
  }
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    const entries: JsoncEntry[] = [];
    for (const [key, value] of Object.entries(obj)) {
      const jsoncValue = jsonToJsoncValue(value);
      if (jsoncValue === null) {
        return null;
      }
      entries.push({
        key,
        value: jsoncValue,
        line: 0,
      });
    }
    return {
      kind: "object",
      entries,
    };
  }
  throw new Error(`unsupported JSON value type: ${typeof v}`);
}
