/** Ported from openclaw extensions/oc-path/src/oc-path/dispatch.ts (MIT License), without the .lobster extension. */
export type OcKind = "md" | "jsonc" | "jsonl" | "yaml";
/** The file kind of an oc:// address, from its extension; null when the extension has no kind. */
export declare function inferKind(filename: string): OcKind | null;
