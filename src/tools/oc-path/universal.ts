/**
 * Resolve and set an oc:// address on a parsed file. Ported from openclaw extensions/oc-path/src/oc-path/universal.ts
 * (MIT License): the JSON, JSONC, JSONL, YAML and Markdown branches.
 */

import { isMap, isScalar, isSeq, type Node } from "yaml";
import type { MdAst } from "./ast.js";
import { setMdOcPath } from "./edit.js";
import { OcPathEditError } from "./edit-error.js";
import { insertMdSource } from "./emit.js";
import { formatFrontmatterValue } from "./frontmatter-format.js";
import type { JsoncAst, JsoncEntry, JsoncValue } from "./jsonc/ast.js";
import { insertJsoncOcPath, setJsoncOcPath } from "./jsonc/edit.js";
import { resolveJsoncOcPath } from "./jsonc/resolve.js";
import type { JsonlAst } from "./jsonl/ast.js";
import { appendJsonlOcPath as appendJsonlLine, setJsonlOcPath } from "./jsonl/edit.js";
import { resolveJsonlOcPath } from "./jsonl/resolve.js";
import type { OcPath } from "./oc-path.js";
import { formatOcPath, isPattern, OcPathError, splitOcPathSlots } from "./oc-path.js";
import { parseMdItemKeyValue } from "./parse.js";
import { resolveMdOcPath } from "./resolve.js";
import { guardSentinel } from "./sentinel.js";
import { slugify } from "./slug.js";
import { sourceLineOffset } from "./source.js";
import type { YamlAst } from "./yaml/ast.js";
import { insertYamlOcPath, setYamlOcPath } from "./yaml/edit.js";
import { resolveYamlOcPath } from "./yaml/resolve.js";

export type OcAst = JsoncAst | JsonlAst | YamlAst | MdAst;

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

type NodeDescriptor =
  | "jsonc-object"
  | "jsonc-array"
  | "jsonl-line"
  | "yaml-map"
  | "yaml-seq"
  | "md-block"
  | "md-item";

type ContainerKind =
  | "jsonc-object"
  | "jsonc-array"
  | "jsonl-file"
  | "yaml-map"
  | "yaml-seq"
  | "md-file"
  | "md-frontmatter"
  | "md-section";

interface InsertionInfo {
  readonly parentPath: OcPath;
  readonly marker: "+" | { kind: "keyed"; key: string } | { kind: "indexed"; index: number };
}

function detectInsertion(path: OcPath, kind: OcAst["kind"]): InsertionInfo | null {
  const slot = path.field !== undefined ? "field" : path.item !== undefined ? "item" : "section";
  const raw = path[slot];
  const segments: (string | undefined)[] =
    (kind === "jsonc" || kind === "yaml") && !raw?.startsWith("+")
      ? splitOcPathSlots(raw)
      : [raw];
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
      `resolveOcPath received a wildcard pattern; use findOcPaths instead: ${formatOcPath(path)}`,
      "OC_PATH_WILDCARD_IN_RESOLVE",
    );
  }
  const insertion = detectInsertion(path, ast.kind);
  if (insertion !== null) {
    if (ast.kind === "md") {
      return resolveMdInsertion(ast, insertion);
    }
    if (ast.kind === "jsonc") {
      return resolveJsoncInsertion(ast, insertion);
    }
    if (ast.kind === "jsonl") {
      if (insertion.parentPath.section !== undefined) {
        return null;
      }
      const lastLine = ast.lines.at(-1)?.line ?? 0;
      return { kind: "insertion-point", container: "jsonl-file", line: lastLine + 1 };
    }
    return resolveYamlInsertion(ast, insertion);
  }

  if (ast.kind === "md") {
    const m = resolveMdOcPath(ast, path);
    if (m === null || m.kind === "root") {
      return resolveUniversalRoot(ast, m);
    }
    if (m.kind === "frontmatter") {
      return { kind: "leaf", valueText: m.node.value, leafType: "string", line: m.node.line };
    }
    if (m.kind === "block" || m.kind === "item") {
      return { kind: "node", descriptor: `md-${m.kind}`, line: m.node.line };
    }
    return { kind: "leaf", valueText: m.value, leafType: "string", line: m.node.line };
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
  if (ast.kind === "jsonl") {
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
  const m = resolveYamlOcPath(ast, path);
  if (m === null || m.kind === "root") {
    return resolveUniversalRoot(ast, m);
  }
  if (m.kind === "scalar" || m.kind === "pair") {
    return yamlScalarToMatch(
      m.value,
      yamlLine(ast, m.node),
      isScalar(m.node) ? m.node.source : undefined,
    );
  }
  return { kind: "node", descriptor: `yaml-${m.kind}`, line: yamlLine(ast, m.node) };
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
    valueText:
      value.kind === "null"
        ? "null"
        : value.kind === "number" && value.source !== undefined
          ? value.source
          : String(value.value),
    leafType: value.kind,
    line,
  };
}

function yamlScalarToMatch(value: unknown, line: number, source?: string): OcMatch {
  const leafType = typeof value;
  if (leafType === "number") {
    const unsafe =
      typeof value === "number" &&
      (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)));
    return {
      kind: "leaf",
      valueText: unsafe && source !== undefined ? source : String(value),
      leafType,
      line,
    };
  }
  if (leafType === "boolean") {
    return { kind: "leaf", valueText: String(value), leafType, line };
  }
  if (value === null) {
    return { kind: "leaf", valueText: "null", leafType: "null", line };
  }
  return { kind: "leaf", valueText: yamlScalarToText(value), leafType: "string", line };
}

function yamlScalarToText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "bigint" || typeof value === "symbol") {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return JSON.stringify(value) ?? "";
}

function yamlLine(ast: YamlAst, node: Node): number {
  const range = node.range;
  return range ? ast.lineCounter.linePos(range[0]).line : 1;
}

function resolveMdInsertion(ast: MdAst, info: InsertionInfo): InsertionMatch | null {
  const p = info.parentPath;
  if (p.section === undefined) {
    return { kind: "insertion-point", container: "md-file", line: 1 };
  }
  if (p.section === "[frontmatter]" && p.item === undefined && p.field === undefined) {
    return { kind: "insertion-point", container: "md-frontmatter", line: 1 };
  }
  if (p.item === undefined && p.field === undefined) {
    const m = resolveMdOcPath(ast, p);
    if (m === null || m.kind !== "block") {
      return null;
    }
    return { kind: "insertion-point", container: "md-section", line: m.node.line };
  }
  return null;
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

function resolveYamlInsertion(ast: YamlAst, info: InsertionInfo): InsertionMatch | null {
  const m = resolveYamlOcPath(ast, info.parentPath);
  if (m === null) {
    return null;
  }
  if (m.kind === "root") {
    const root = ast.doc.contents;
    if (isMap(root)) {
      return { kind: "insertion-point", container: "yaml-map", line: 1 };
    }
    if (isSeq(root)) {
      return { kind: "insertion-point", container: "yaml-seq", line: 1 };
    }
    return null;
  }
  if (m.kind === "pair" || m.kind === "scalar") {
    return null;
  }
  return { kind: "insertion-point", container: `yaml-${m.kind}`, line: yamlLine(ast, m.node) };
}

type SetOcPathOptions = {
  /** Parse the value as JSON for a JSON, JSONC or JSONL leaf; without it the value is coerced to the leaf's type. */
  readonly valueJson?: boolean;
};

export function setOcPath(
  ast: OcAst,
  path: OcPath,
  value: string,
  options: SetOcPathOptions = {},
): OcAst {
  if (options.valueJson === true && (ast.kind === "md" || ast.kind === "yaml")) {
    throw new OcPathEditError(
      "not-writable",
      "valueJson only applies to JSON, JSONC and JSONL; pass a plain value for Markdown or YAML",
    );
  }
  if (isPattern(path)) {
    throw new OcPathEditError(
      "wildcard-not-allowed",
      "setOcPath requires a concrete path; use findOcPaths to enumerate matches first",
    );
  }
  const insertion = detectInsertion(path, ast.kind);
  if (insertion !== null) {
    if (ast.kind === "md") {
      guardSentinel(value, () => formatOcPath(path));
      return setMdInsertion(ast, insertion, value);
    }
    if (ast.kind === "jsonc") {
      return setJsoncInsertion(ast, insertion, value);
    }
    if (ast.kind === "jsonl") {
      if (insertion.parentPath.section !== undefined || insertion.marker !== "+") {
        throw new OcPathEditError(
          "not-writable",
          "jsonl insertion only supports oc://FILE/+ append",
        );
      }
      const parsed = parseJsonInput(value, "jsonl line append");
      return appendJsonlLine(ast, parsed);
    }
    if (ast.doc.errors.length > 0) {
      throw new OcPathEditError("parse-error");
    }
    return insertYamlOcPath(ast, insertion.parentPath, insertion.marker, parseYamlInput(value));
  }
  if (ast.kind === "md") {
    return setMdOcPath(ast, path, value);
  }
  if (ast.kind === "yaml") {
    return setYamlLeaf(ast, path, value);
  }
  return setStructuredLeaf(ast, path, value, options);
}

function setMdInsertion(ast: MdAst, info: InsertionInfo, value: string): OcAst {
  const p = info.parentPath;
  if (p.section === undefined) {
    if (info.marker !== "+") {
      throw new OcPathEditError("not-writable", "md file-level insertion uses bare `+`");
    }
    const gap =
      ast.raw.replace(/^\uFEFF/, "").length > 0 && !ast.raw.replace(/\r\n?/g, "\n").endsWith("\n\n")
        ? "\n"
        : "";
    return insertMdSource(ast, ast.raw.length, `${gap}## ${value}`, (shifted, line) => ({
      ...shifted,
      blocks: [
        ...shifted.blocks,
        {
          heading: value,
          slug: slugify(value),
          line: line + gap.length,
          bodyText: "",
          items: [],
        },
      ],
    }));
  }

  if (p.section === "[frontmatter]" && p.item === undefined && p.field === undefined) {
    if (typeof info.marker !== "object" || info.marker.kind !== "keyed") {
      throw new OcPathEditError("not-writable", "md frontmatter insertion requires +key");
    }
    const key = info.marker.key;
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key)) {
      throw new OcPathEditError(
        "not-writable",
        "md frontmatter keys must start with an ASCII letter or underscore and contain only ASCII letters, digits, underscores, or hyphens",
      );
    }
    if (ast.frontmatter.some((e) => e.key === key)) {
      throw new OcPathEditError(
        "type-mismatch",
        `frontmatter key '${key}' already exists; use set, not insert`,
      );
    }
    const endLine = ast.frontmatterEndLine;
    const hasFrontmatter = endLine !== undefined;
    const offset =
      endLine !== undefined
        ? sourceLineOffset(ast.raw, endLine)
        : ast.raw.startsWith("\uFEFF")
          ? 1
          : 0;
    const entry = `${key}: ${formatFrontmatterValue(value)}`;
    return insertMdSource(
      ast,
      offset,
      hasFrontmatter ? entry : `---\n${entry}\n---`,
      (shifted, line) => ({
        ...shifted,
        frontmatterEndLine: hasFrontmatter ? shifted.frontmatterEndLine : line + 2,
        frontmatter: [
          ...shifted.frontmatter,
          { key, value, line: line + (hasFrontmatter ? 0 : 1) },
        ],
      }),
    );
  }

  if (p.item === undefined && p.field === undefined) {
    if (info.marker !== "+") {
      throw new OcPathEditError("not-writable", "md section insertion uses bare `+`");
    }
    const match = resolveMdOcPath(ast, p);
    if (match?.kind !== "block") {
      throw new OcPathEditError("unresolved");
    }
    const blockIdx = ast.blocks.indexOf(match.node);
    const kv = parseMdItemKeyValue(value);
    const itemLine = `- ${value}`;
    const nextBlock = ast.blocks[blockIdx + 1];
    const offset = nextBlock ? sourceLineOffset(ast.raw, nextBlock.line) : ast.raw.length;
    return insertMdSource(ast, offset, itemLine, (shifted, line) => ({
      ...shifted,
      blocks: shifted.blocks.map((entry, index) =>
        index !== blockIdx
          ? entry
          : {
              ...entry,
              items: [
                ...entry.items,
                {
                  text: value,
                  slug: slugify(kv?.key ?? value),
                  line,
                  textLine: line,
                  ...(kv === undefined ? {} : { kv }),
                },
              ],
            },
      ),
    }));
  }

  throw new OcPathEditError("not-writable");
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

function setStructuredLeaf(
  ast: JsoncAst | JsonlAst,
  path: OcPath,
  value: string,
  options: SetOcPathOptions,
): OcAst {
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
  const coerced =
    options.valueJson === true
      ? parseJsoncReplacement(value, leafValue)
      : coerceJsoncLeaf(value, leafValue);
  if (coerced === null) {
    throw new OcPathEditError("parse-error", `cannot coerce "${value}" to ${leafValue.kind}`);
  }
  return set(coerced);
}

function parseJsoncReplacement(valueText: string, existing: JsoncValue): JsoncValue | null {
  const parsed = tryParseJson(valueText);
  if (parsed === undefined) {
    return null;
  }
  const parsedValue = jsonToJsoncValue(parsed);
  if (parsedValue === null) {
    return null;
  }
  return existing.line === undefined ? parsedValue : { ...parsedValue, line: existing.line };
}

function setYamlLeaf(ast: YamlAst, path: OcPath, value: string): OcAst {
  if (ast.doc.errors.length > 0) {
    throw new OcPathEditError("parse-error");
  }
  const existing = resolveYamlOcPath(ast, path);
  if (existing === null) {
    throw new OcPathEditError("unresolved");
  }
  if (existing.kind === "root" || existing.kind === "map" || existing.kind === "seq") {
    throw new OcPathEditError("not-writable");
  }
  const current = existing.value;
  const coerced = coerceYamlValue(value, current);
  if (coerced === undefined) {
    throw new OcPathEditError("parse-error", `cannot coerce "${value}" to ${typeof current}`);
  }
  return setYamlOcPath(ast, path, coerced);
}

function coerceYamlValue(value: string, current: unknown): unknown {
  if (typeof current === "number") {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) {
      return undefined;
    }
    const n = Number(value);
    // Number rounds a number it cannot hold exactly; refuse it rather than write a different number.
    if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) {
      return undefined;
    }
    return n;
  }
  if (typeof current === "boolean") {
    if (value === "true") {
      return true;
    }
    if (value === "false") {
      return false;
    }
    return undefined;
  }
  if (current === null) {
    return parseYamlInput(value);
  }
  return value;
}

/**
 * A value that parses as JSON is written as JSON. JSON.parse rounds a number it cannot hold exactly, so a number that is not
 * finite, or is an integer beyond 2^53, is refused at any depth of the value.
 */
function parseYamlInput(value: string): unknown {
  const parsed = tryParseJson(value);
  if (parsed === undefined) {
    return value;
  }
  const pending: unknown[] = [parsed];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node === "number") {
      if (!Number.isFinite(node) || (Number.isInteger(node) && !Number.isSafeInteger(node))) {
        throw new OcPathEditError("parse-error", `${value.trim()} holds a number YAML cannot hold exactly`);
      }
    } else if (Array.isArray(node)) {
      for (const item of node) pending.push(item);
    } else if (node !== null && typeof node === "object") {
      for (const item of Object.values(node)) pending.push(item);
    }
  }
  return parsed;
}

function coerceJsoncLeaf(valueText: string, existing: JsoncValue): JsoncValue | null {
  const lineExt = existing.line !== undefined ? { line: existing.line } : {};
  if (existing.kind === "string") {
    return { kind: "string", value: valueText, ...lineExt };
  }
  if (existing.kind === "number") {
    const text = valueText.trim();
    const n = text === "" ? Number.NaN : Number(text);
    // Number rounds a number it cannot hold exactly; refuse it rather than write a different number (as YAML does).
    if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) {
      return null;
    }
    return { kind: "number", value: n, ...lineExt };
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
    // JSON.parse rounds a number it cannot hold exactly: refuse a non-finite one and an integer beyond 2^53, as YAML does.
    if (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))) {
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
