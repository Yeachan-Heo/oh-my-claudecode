/**
 * Signing of a challenged evidence bundle with an Ed25519 key. Before signing, the evidence is collected again from
 * GitHub and must have the same digest. The signature covers the canonical message of the challenge fields.
 */
import { type KeyObject } from 'node:crypto';
import { type Challenge } from './challenge.js';
import { type CiBundle } from './bundle.js';
import type { CiPolicy } from './policy.js';
/** The bytes the signature covers: the challenge fields that bind the evidence, the nonce included. */
export declare function signedMessage(challenge: Pick<Challenge, 'nonce' | 'artifact_sha256' | 'commit' | 'run_id' | 'attempt'>): Buffer;
export declare function readChallenge(text: string): Challenge;
export declare function loadSigningKey(pem: string): KeyObject;
export interface SignInput {
    bundle: CiBundle;
    challenge: Challenge;
    privateKey: KeyObject;
    policy: CiPolicy;
    omcRoot: string;
    now: number;
    /** The gh executable used for the fresh collection; the default looks it up on PATH. */
    ghBinary?: string;
}
/**
 * Signs the challenge for the bundle. Refuses a challenge that does not match the bundle, has expired, was not issued
 * here, or was already used; refuses when a fresh collection does not reproduce the bundle digest. Marks the nonce used.
 * Returns the canonical signed record: the challenge fields plus the base64 signature.
 */
export declare function signChallenge({ bundle, challenge, privateKey, policy, omcRoot, now, ghBinary }: SignInput): string;
