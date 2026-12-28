/**
 * BLAKE3 in hash mode with a 32-byte output. Cloudflare Pages Direct Upload names each asset by the first 32 hex
 * characters of BLAKE3(base64(bytes) + extension) (manifest key in the deployment request). Node's crypto has no
 * BLAKE3 and the plan adds no dependency, so this follows the BLAKE3 specification. The tests check it against the
 * reference test vectors (https://github.com/BLAKE3-team/BLAKE3, Apache-2.0 or CC0).
 */
/** The 32-byte BLAKE3 hash of `input`. */
export declare function blake3(input: Uint8Array): Uint8Array;
/** The 64-character lowercase hex form of {@link blake3}. */
export declare function blake3Hex(input: Uint8Array): string;
