/**
 * Wildcard, union, predicate and positional expansion of an oc:// pattern over a parsed JSON, JSONC or JSONL file.
 * Ported from openclaw extensions/oc-path/src/oc-path/find.ts (MIT License): the JSON, JSONC and JSONL walkers.
 */
import type { OcPath } from "./oc-path.js";
import type { OcAst, OcMatch } from "./universal.js";
export interface OcPathMatch {
    readonly path: OcPath;
    readonly match: OcMatch;
}
export declare function findOcPaths(ast: OcAst, pattern: OcPath): readonly OcPathMatch[];
