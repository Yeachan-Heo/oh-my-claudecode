/** Ported from openclaw extensions/oc-path/src/oc-path/yaml/resolve.ts (MIT License). */
import { isAlias, isMap, isScalar, isSeq, type Document, type Node, type Pair } from "yaml";
import type { OcPath } from "../oc-path.js";
import {
  isPositionalSeg,
  parseArrayIndexSegment,
  resolvePositionalSeg,
  splitOcPathSlots,
  unquoteSeg,
} from "../oc-path.js";
import type { YamlAst } from "./ast.js";

type YamlOcPathMatch =
  | { readonly kind: "root"; readonly node: YamlAst }
  | ({ readonly node: Node; readonly path: readonly unknown[] } & (
      | { readonly kind: "scalar"; readonly value: unknown }
      | { readonly kind: "map" }
      | { readonly kind: "seq" }
      | { readonly kind: "pair"; readonly value: unknown }
    ));

export function resolveYamlOcPath(ast: YamlAst, path: OcPath): YamlOcPathMatch | null {
  const segments = splitOcPathSlots(path.section, path.item, path.field);

  if (segments.length === 0) {
    return { kind: "root", node: ast };
  }

  return walkNode(ast.doc, ast.doc.contents, segments, 0, []);
}

/**
 * Alias targets cached per document: yaml resolves an alias by scanning the document, so re-resolving the same alias
 * for every find match would cost one document scan per match.
 */
const aliasTargetsByDoc = new WeakMap<Document, WeakMap<object, Node | null>>();

export function derefYamlNode(doc: Document | undefined, node: unknown): Node | null {
  if (isAlias(node)) {
    if (doc === undefined) {
      return null;
    }
    let targets = aliasTargetsByDoc.get(doc);
    if (targets === undefined) {
      targets = new WeakMap();
      aliasTargetsByDoc.set(doc, targets);
    }
    let target = targets.get(node);
    if (target === undefined) {
      target = node.resolve(doc) ?? null;
      targets.set(node, target);
    }
    return target;
  }
  return (node as Node | null) ?? null;
}

/**
 * The first pair of each key of one map, as find finds it. A find resolves every match again, so one map can be
 * searched once per match: the index is built once per items list, and a lookup is a hash lookup.
 */
const mapKeyIndex = new WeakMap<readonly Pair[], ReadonlyMap<string, Pair>>();

function mapKeyIndexFor(items: readonly Pair[]): ReadonlyMap<string, Pair> {
  let index = mapKeyIndex.get(items);
  if (index === undefined) {
    const built = new Map<string, Pair>();
    for (const pair of items) {
      const key = String(isScalar(pair.key) ? pair.key.value : pair.key);
      if (!built.has(key)) {
        built.set(key, pair);
      }
    }
    mapKeyIndex.set(items, built);
    index = built;
  }
  return index;
}

export function findYamlMapPair(node: Node, key: string): Pair | undefined {
  if (!isMap(node)) {
    return undefined;
  }
  return mapKeyIndexFor(node.items).get(key);
}

function walkNode(
  doc: Document,
  rawNode: unknown,
  segments: readonly string[],
  i: number,
  walked: readonly unknown[],
): YamlOcPathMatch | null {
  const node = derefYamlNode(doc, rawNode);
  if (node === null) {
    return null;
  }
  const rawSeg = segments[i];

  if (rawSeg === undefined) {
    if (isMap(node)) {
      return { kind: "map", node, path: walked };
    }
    if (isSeq(node)) {
      return { kind: "seq", node, path: walked };
    }
    if (isScalar(node)) {
      return { kind: "scalar", node, value: node.value, path: walked };
    }
    return null;
  }
  let seg = unquoteSeg(rawSeg);
  if (rawSeg.length === 0) {
    return null;
  }

  if (isPositionalSeg(rawSeg)) {
    const concrete = resolveYamlPositionalSegment(node, rawSeg);
    if (concrete !== null) {
      seg = concrete;
    }
  }

  if (isMap(node)) {
    const pair = findYamlMapPair(node, seg);
    if (pair === undefined) {
      return null;
    }
    const key = isScalar(pair.key) ? pair.key.value : seg;
    const childWalked = [...walked, key];
    const value = derefYamlNode(doc, pair.value);
    if (i === segments.length - 1 && isScalar(value)) {
      return {
        kind: "pair",
        node: value,
        value: value.value,
        path: childWalked,
      };
    }
    return walkNode(doc, value, segments, i + 1, childWalked);
  }

  if (isSeq(node)) {
    const idx = parseArrayIndexSegment(seg, node.items.length);
    if (idx === null) {
      return null;
    }
    const child = node.items[idx];
    return walkNode(doc, child, segments, i + 1, [...walked, idx]);
  }

  return null;
}

export function resolveYamlPositionalSegment(node: Node, seg: string): string | null {
  if (isMap(node)) {
    const keys = node.items.map((p) => String(isScalar(p.key) ? p.key.value : p.key));
    return resolvePositionalSeg(seg, { indexable: false, size: keys.length, keys });
  }
  if (isSeq(node)) {
    return resolvePositionalSeg(seg, { indexable: true, size: node.items.length });
  }
  return null;
}
