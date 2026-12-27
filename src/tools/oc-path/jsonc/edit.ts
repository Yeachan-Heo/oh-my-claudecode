/** Ported from openclaw extensions/oc-path/src/oc-path/jsonc/edit.ts (MIT License). */

import {
  applyEdits,
  findNodeAtLocation,
  format,
  type Edit,
  type FormattingOptions,
  modify,
  parseTree,
} from "jsonc-parser";
import { OcPathEditError } from "../edit-error.js";
import { emitJsoncObjectEntries, guardedJsoncKeyPath } from "../emit.js";
import type { OcPath } from "../oc-path.js";
import { splitOcPathSlots } from "../oc-path.js";
import { guardSentinel } from "../sentinel.js";
import type { JsoncAst, JsoncValue } from "./ast.js";
import { findEffectiveJsoncNode, parseJsonc } from "./parse.js";
import { resolveJsoncValueOcPath } from "./resolve-value.js";

type JsoncEditPath = Array<string | number>;
const FORMATTING: FormattingOptions = { insertSpaces: true, tabSize: 2 };

type JsoncEditTarget = { readonly path: JsoncEditPath; readonly value: JsoncValue };

export function setJsoncOcPath(ast: JsoncAst, path: OcPath, newValue: JsoncValue): JsoncAst {
  if (ast.root === null) {
    throw new OcPathEditError("no-root");
  }

  const target = resolveEditTarget(ast.root, splitOcPathSlots(path.section, path.item, path.field));
  if (target === null) {
    throw new OcPathEditError("unresolved");
  }
  const tree = parseTree(ast.raw, [], { allowTrailingComma: true });
  const node = tree && findEffectiveJsoncNode(tree, target.path);
  if (!node) {
    throw new OcPathEditError("unresolved");
  }
  const content = JSON.stringify(
    jsoncValueToJson(newValue, `oc://${path.file}/${target.path.join("/")}`),
  );
  const replaced = applyEdits(ast.raw, [{ offset: node.offset, length: node.length, content }]);
  return reparse(formatEditedRange(replaced, node.offset, content.length));
}

export function insertJsoncOcPath(
  ast: JsoncAst,
  parentPath: OcPath,
  indexOrKey: number | string,
  newValue: JsoncValue,
): JsoncAst {
  if (ast.root === null) {
    throw new OcPathEditError("no-root");
  }

  const target = resolveEditTarget(
    ast.root,
    splitOcPathSlots(parentPath.section, parentPath.item, parentPath.field),
  );
  if (target === null) {
    throw new OcPathEditError("unresolved");
  }
  if (typeof indexOrKey === "string") {
    if (
      target.value.kind !== "object" ||
      target.value.entries.some((entry) => entry.key === indexOrKey)
    ) {
      throw new OcPathEditError("unresolved");
    }
    guardedJsoncKeyPath(indexOrKey, `oc://${[parentPath.file, ...target.path].join("/")}`);
  } else if (target.value.kind !== "array") {
    throw new OcPathEditError("unresolved");
  }

  const tree = parseTree(ast.raw, [], { allowTrailingComma: true });
  if (tree && findNodeAtLocation(tree, target.path) !== findEffectiveJsoncNode(tree, target.path)) {
    throw new OcPathEditError(
      "not-writable",
      "insertion under a duplicated key is ambiguous; merge the duplicate keys into one (keeping the last, effective value), then retry the insertion",
    );
  }
  const segment = typeof indexOrKey === "number" && indexOrKey < 0 ? -1 : indexOrKey;
  const editPath = [...target.path, segment];
  return applyJsoncEdit(ast, editPath, newValue, typeof segment === "number", parentPath.file);
}

/**
 * Inserts the value as one unformatted edit, then formats only the inserted text:
 * the bytes around it (comments, indentation, trailing commas, line endings) stay.
 */
function applyJsoncEdit(
  ast: JsoncAst,
  path: JsoncEditPath,
  newValue: JsoncValue,
  isArrayInsertion: boolean,
  file: string,
): JsoncAst {
  const json = jsoncValueToJson(newValue, `oc://${file}/${path.join("/")}`);
  if (isArrayInsertion && path[path.length - 1] === 0) {
    const onOwnLine = insertFirstElementOnOwnLine(ast.raw, path.slice(0, -1), JSON.stringify(json));
    if (onOwnLine !== null) {
      return reparse(onOwnLine);
    }
  }
  const edits = modify(ast.raw, path, json, { isArrayInsertion });
  if (edits.length !== 1) {
    throw new OcPathEditError("unresolved");
  }
  const [edit] = edits;
  const moved = keepLineCommentWithPreviousMember(ast.raw, edit);
  const inserted = applyEdits(ast.raw, [moved]);
  return reparse(formatEditedRange(inserted, moved.offset, moved.content.length));
}

/** A line comment that follows the previous member on its line, with the comma before it when the member has one. */
const COMMENT_AFTER_MEMBER = /^([ \t]*,)?[ \t]*\/\/[^\r\n]*/;

/**
 * modify() puts the new member right after the previous one, which is in front of that member's line comment, so the comment
 * would end up on the new member's line. The edit is moved past the comment: the member keeps its comment, and the new member
 * starts on the next line.
 */
function keepLineCommentWithPreviousMember(raw: string, edit: Edit): Edit {
  const match = COMMENT_AFTER_MEMBER.exec(raw.slice(edit.offset));
  if (match === null || !edit.content.startsWith(",")) {
    return edit;
  }
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const member = edit.content.slice(1);
  const comment = match[0];
  const content = match[1] === undefined ? `,${comment}${eol}${member}` : `${comment}${eol}${member},`;
  return { offset: edit.offset, length: comment.length, content };
}

/**
 * An element inserted at index 0 goes in front of the first element. When that element starts its own line, the new element
 * takes its own line too, with the same indentation; a single-line array keeps the edit modify() makes.
 */
function insertFirstElementOnOwnLine(raw: string, arrayPath: JsoncEditPath, value: string): string | null {
  const tree = parseTree(raw, [], { allowTrailingComma: true });
  const array = tree ? findNodeAtLocation(tree, arrayPath) : undefined;
  const first = array?.type === "array" ? array.children?.[0] : undefined;
  if (first === undefined) {
    return null;
  }
  const indent = raw.slice(raw.lastIndexOf("\n", first.offset - 1) + 1, first.offset);
  if (!/^[ \t]*$/.test(indent)) {
    return null;
  }
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  return applyEdits(raw, [{ offset: first.offset, length: 0, content: `${value},${eol}${indent}` }]);
}

/** Formats only the `length` characters at `offset`; edits never reach outside that range. */
function formatEditedRange(text: string, offset: number, length: number): string {
  return applyEdits(
    text,
    format(text, { offset, length }, { ...FORMATTING, keepLines: false }),
  );
}

function reparse(nextRaw: string): JsoncAst {
  const reparsed = parseJsonc(nextRaw);
  if (reparsed.root === null) {
    throw new OcPathEditError("unresolved");
  }
  return reparsed;
}

function resolveEditTarget(root: JsoncValue, segments: readonly string[]): JsoncEditTarget | null {
  const match = resolveJsoncValueOcPath(root, segments);
  return (
    match && {
      path: match.path,
      value: match.kind === "object-entry" ? match.node.value : match.node,
    }
  );
}

function jsoncValueToJson(value: JsoncValue, guardPath: string): unknown {
  if (value.kind === "null") {
    return null;
  }
  if (value.kind === "string" || value.kind === "number" || value.kind === "boolean") {
    guardSentinel(value.value, guardPath);
    return value.value;
  }
  if (value.kind === "array") {
    return value.items.map((item, index) => jsoncValueToJson(item, `${guardPath}/${index}`));
  }
  return Object.fromEntries(
    emitJsoncObjectEntries(value.entries, guardPath, (entry, path) => [
      entry.key,
      jsoncValueToJson(entry.value, path),
    ]),
  );
}
