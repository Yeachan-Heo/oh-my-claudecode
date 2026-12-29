/**
 * Agent card signatures (A2A v1.0 section 8.4): each `signatures[]` entry is a
 * compact JWS whose payload is the card without `signatures`, canonicalized with
 * JSON Canonicalization Scheme (RFC 8785).
 *
 * The official a2a-sdk canonicalizes a slightly different value: it drops empty
 * values (null, "", [], {}) before canonicalizing. A probe against SDK-signed
 * cards showed that the literal form rejects a card with `"capabilities": {}`
 * that the SDK signed. So a signature is accepted over either byte string. Both
 * bind the same non-empty content, because the second one only removes values
 * that carry none.
 *
 * Env: OMC_A2A_TRUSTED_SIGNERS names a JWKS file. Set it, and a card that has
 * signatures is accepted when at least one of them verifies against it; the
 * others are not required to verify. A card whose signatures were removed is
 * accepted unless OMC_A2A_REQUIRE_CARD_SIGNATURE=1, which also refuses a card
 * with no signature. Without the trusted set nothing is checked. The jku header
 * is not followed: keys come only from the local file.
 */
/**
 * Check the card's signatures against OMC_A2A_TRUSTED_SIGNERS. Throws when the
 * check is on and fails. Does nothing when OMC_A2A_TRUSTED_SIGNERS is unset.
 */
export declare function verifyAgentCardSignature(card: unknown, env: NodeJS.ProcessEnv): void;
