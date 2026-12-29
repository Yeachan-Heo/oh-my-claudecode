/**
 * Signatures of A2A requests and replies. A caller signs, with its ed25519 identity key, the method path, the SHA-256 of the body,
 * the public key of the instance it addresses (X-A2A-To) and the time it signs at (X-A2A-Time, milliseconds); the signature is
 * X-A2A-Sig. The server accepts a request only when the signature checks with the public key of the accepted peer that X-A2A-Peer
 * names, the addressee is this instance, and the time is inside SIGNATURE_WINDOW_MS. A knock has no addressee yet: X-A2A-To is empty.
 *
 * The server signs each reply with its own key over the request signature and the SHA-256 of the reply body (X-A2A-Reply-Sig),
 * so a reply binds to the one request it answers.
 */
export declare const A2A_PATH = "/a2a/v1";
export declare const REPLY_SIGNATURE_HEADER = "x-a2a-reply-sig";
/** How far a request time may be from now, either way, in milliseconds. */
export declare const SIGNATURE_WINDOW_MS: number;
export interface RequestSignature {
    signature: string;
    recipient: string;
    time: string;
}
/**
 * The headers of one signed request from `identity` to `recipient`: its SPKI public key in base64, or '' for a knock. `now` is
 * the time the signature names, in milliseconds since the epoch.
 */
export declare function signedHeaders(identity: {
    name: string;
    privateKey: string;
}, path: string, body: string, recipient: string, now?: number): Record<string, string>;
/** Whether `request` is a valid signature of this body, addressed to `expectedRecipient`, at a time inside the window. */
export declare function verifyRequest(publicKey: string, path: string, body: string, request: RequestSignature, expectedRecipient: string, now?: number): boolean;
/** Base64 signature of a reply made with the server's PKCS8 key, bound to the request signature it answers. */
export declare function signReply(privateKey: string, request: string, body: string): string;
/** Whether `signature` is the reply signature of `body` to the request signed as `request`, under this SPKI public key. */
export declare function verifyReply(publicKey: string, request: string, body: string, signature: string): boolean;
