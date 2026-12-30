/**
 * oc:// address: parsing, formatting and the segment grammar shared by the file kinds.
 * Ported from openclaw extensions/oc-path/src/oc-path/oc-path.ts (MIT License).
 * The openclaw plugin-sdk helpers (expectDefined, containsAsciiControlCharacter) are replaced by local equivalents.
 */
export declare const MAX_SUB_SEGMENTS_PER_SLOT = 64;
export declare const MAX_TRAVERSAL_DEPTH = 256;
export declare function expectDefined<T>(value: T | undefined, invariant: string): T;
export interface OcPath {
    readonly file: string;
    readonly section?: string;
    readonly item?: string;
    readonly field?: string;
    readonly session?: string;
}
export declare class OcPathError extends Error {
    readonly code: string;
    constructor(message: string, code: string);
}
export declare function parseOcPath(input: string): OcPath;
/**
 * The oc:// text of a path. A path that contains the masking marker is refused, so it is never written back; `forRead` lists
 * it as it is (find shows the keys of the file, and one key with the marker must not fail the whole listing).
 */
export declare function formatOcPath(path: OcPath, options?: {
    readonly forRead?: boolean;
}): string;
export declare const POS_FIRST = "$first";
export declare const POS_LAST = "$last";
export declare function isPositionalSeg(seg: string): boolean;
export declare function isOrdinalSeg(seg: string): boolean;
export declare function parseOrdinalSeg(seg: string): number | null;
export declare function parseArrayIndexSegment(seg: string, length: number): number | null;
interface PositionalContainer {
    readonly indexable: boolean;
    readonly size: number;
    readonly keys?: readonly string[];
}
export declare function resolvePositionalSeg(seg: string, container: PositionalContainer): string | null;
export declare const WILDCARD_SINGLE = "*";
export declare const WILDCARD_RECURSIVE = "**";
export declare function isPattern(path: OcPath): boolean;
export declare function isUnionSeg(seg: string): boolean;
export declare function parseUnionSeg(seg: string): readonly string[] | null;
type PredicateOp = "=" | "!=" | "<" | "<=" | ">" | ">=";
export declare function isPredicateSeg(seg: string): boolean;
export interface PredicateSpec {
    readonly key: string;
    readonly op: PredicateOp;
    readonly value: string;
}
export declare function parsePredicateSeg(seg: string): PredicateSpec | null;
export declare function evaluatePredicate(actual: string | null, pred: PredicateSpec): boolean;
export declare function splitRespectingBrackets(s: string, delim: string, originalInput?: string): string[];
export declare function splitOcPathSlots(...slots: readonly (string | undefined)[]): string[];
export declare function unquoteSeg(seg: string): string;
export declare function quoteSeg(value: string): string;
export {};
