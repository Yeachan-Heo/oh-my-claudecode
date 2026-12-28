/** Ported from openclaw extensions/oc-path/src/oc-path/edit-error.ts (MIT License). */
export declare class OcPathEditError extends Error {
    readonly reason: "unresolved" | "no-root" | "not-writable" | "no-item-kv" | "not-a-value-line" | "parse-error" | "type-mismatch" | "wildcard-not-allowed";
    readonly detail?: string | undefined;
    constructor(reason: "unresolved" | "no-root" | "not-writable" | "no-item-kv" | "not-a-value-line" | "parse-error" | "type-mismatch" | "wildcard-not-allowed", detail?: string | undefined);
}
