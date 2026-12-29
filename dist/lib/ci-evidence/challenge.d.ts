/**
 * The controller challenge. OMC issues it for one evidence bundle and keeps the nonce journal: every nonce is
 * written `issued` here and `used` by the signing step, so a challenge signs once and only inside its time to live.
 */
import type { CiBundle } from './bundle.js';
/** Time to live of a challenge, in seconds. */
export declare const CHALLENGE_TTL_S = 3600;
export type NonceState = 'issued' | 'used';
export interface Challenge {
    v: 1;
    nonce: string;
    artifact_sha256: string;
    commit: string;
    run_id: number;
    attempt: number;
    issued_at: string;
    ttl_s: number;
}
export declare function appendNonceState(omcRoot: string, nonce: string, state: NonceState, at: string): void;
/** The last state written for a nonce, or undefined. A damaged journal refuses, as its nonces cannot be trusted. */
export declare function nonceState(omcRoot: string, nonce: string): NonceState | undefined;
/** The time the journal recorded for the issue of a nonce (its `at`), or undefined. Signing takes the issue time from here, not from the file. */
export declare function nonceIssuedAt(omcRoot: string, nonce: string): string | undefined;
/** Issues a challenge for a verified bundle and journals its nonce as issued. Returns the canonical challenge text. */
export declare function issueChallenge(bundle: CiBundle, omcRoot: string, now: number): string;
