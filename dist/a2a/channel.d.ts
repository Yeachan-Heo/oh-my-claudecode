/**
 * Protected channel of the A2A server (switch OMC_A2A_GUARD=1). Each instance keeps an X25519 key pair beside its ed25519
 * identity (channel.json, mode 0600); the public key travels in the card. A message travels as one sealed envelope: an
 * ephemeral X25519 key, HKDF-SHA256 over the shared secret, and AES-256-GCM. A relay or a sniffer sees no plaintext.
 *
 * knockUntilDecided asks an unknown instance to become a peer, again every 30 seconds, until it is accepted or revoked.
 */
export interface ChannelKeys {
    /** SPKI DER, base64. */
    publicKey: string;
    /** PKCS8 DER, base64. */
    privateKey: string;
}
/** The keys of one peer as the fingerprint sees them: its identity key and its channel key. */
export interface PeerKeys {
    publicKey: string;
    channelKey: string;
}
export interface Envelope {
    v: 1;
    epk: string;
    iv: string;
    tag: string;
    ct: string;
}
export declare function readChannel(stateDir: string): ChannelKeys | undefined;
/** The channel key pair of this state dir, created on first use. */
export declare function ensureChannelKeys(stateDir: string): ChannelKeys;
/**
 * The fingerprint of a pair of instances: SHA-256 over both instances' keys in a fixed order, so both sides print the same
 * value. The two sides compare it outside the channel before they accept each other.
 */
export declare function channelFingerprint(a: PeerKeys, b: PeerKeys): string;
/** Seals a text for the recipient's channel key. The sender needs no key of its own. */
export declare function seal(plaintext: string, recipientChannelKey: string): Envelope;
/** Opens an envelope with this instance's channel private key. A wrong key or a changed envelope throws. */
export declare function open(envelope: Envelope, privateKey: string): string;
/**
 * Sends the knock now and then every intervalMs, until isDecided reports that the peer is accepted or revoked, or until timeoutMs
 * has passed. Resolves 'decided' or 'timeout'. A send that throws ends the wait with that error: the send decides which failures
 * are worth another knock, and a refusal is not one of them.
 */
export declare function knockUntilDecided(options: {
    send(): Promise<void>;
    isDecided(): boolean;
    intervalMs?: number;
    timeoutMs?: number;
}): Promise<'decided' | 'timeout'>;
