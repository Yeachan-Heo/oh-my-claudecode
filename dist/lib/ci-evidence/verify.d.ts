/**
 * Verification of a signed evidence record against its bundle and the public key: the bundle digest, the record fields
 * that bind it, and the Ed25519 signature over the canonical message of those fields.
 */
/** Throws when the signed record does not verify for the bundle; returns normally when it does. */
export declare function verifySignedEvidence(bundleText: string, signedText: string, publicKeyPem: string): void;
