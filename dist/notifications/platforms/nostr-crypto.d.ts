/**
 * Nostr primitives: BIP-340 Schnorr signatures for event ids (secp256k1, BigInt arithmetic, since node:crypto has no
 * Schnorr), NIP-04 direct-message encryption (ECDH on secp256k1 through node:crypto, AES-256-CBC), and event ids and
 * signature checks. This is not constant-time; it signs only with keys the owner configures locally.
 */
/** The 32-byte x-only public key of a 32-byte secret key. */
export declare function schnorrPublicKey(secretKey: Buffer): Buffer;
/** BIP-340 signature of a 32-byte message. The aux bytes make the nonce unique; tests fix them to check the vectors. */
export declare function schnorrSign(message: Buffer, secretKey: Buffer, aux?: Buffer): Buffer;
/** BIP-340 verification of a signature by an x-only public key. */
export declare function schnorrVerify(message: Buffer, publicKey: Buffer, signature: Buffer): boolean;
export declare function nip04Encrypt(plaintext: string, secretKey: Buffer, peerPublicKey: string): string;
export declare function nip04Decrypt(content: string, secretKey: Buffer, peerPublicKey: string): string;
export interface NostrEvent {
    id: string;
    pubkey: string;
    created_at: number;
    kind: number;
    tags: string[][];
    content: string;
    sig: string;
}
export declare function nostrEventId(event: Omit<NostrEvent, "id" | "sig">): string;
export declare function signNostrEvent(unsigned: Omit<NostrEvent, "id" | "sig" | "pubkey"> & {
    pubkey?: string;
}, secretKey: Buffer): NostrEvent;
/** True when the id matches the content and the signature is valid for the author. */
export declare function verifyNostrEvent(event: NostrEvent): boolean;
