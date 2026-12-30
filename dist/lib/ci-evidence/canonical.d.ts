/**
 * Canonical JSON and SHA-256 helpers shared by the CI evidence bundle, challenge and signature.
 * The canonical form has sorted object keys and no white space; its bytes are what is hashed and signed.
 * Design follows secure-planning/V5.md (MIT).
 */
/** A failed evidence command. The command exits with code 2 and writes no output file. */
export declare class CiEvidenceError extends Error {
    constructor(message: string);
}
/** Largest policy, bundle or challenge document read or written, in bytes. */
export declare const MAX_DOCUMENT_BYTES: number;
export declare function canonicalJson(value: unknown): string;
export declare function sha256Hex(data: string | Uint8Array): string;
export declare function isRecord(value: unknown): value is Record<string, unknown>;
