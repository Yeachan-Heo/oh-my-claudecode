/**
 * The controller challenge. OMC issues it for one evidence bundle and keeps the nonce journal: every nonce is
 * written `issued` here and `used` by the signing step, so a challenge signs once and only inside its time to live.
 */

import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CiBundle } from './bundle.js';
import { canonicalJson, CiEvidenceError, isRecord } from './canonical.js';

/** Time to live of a challenge, in seconds. */
export const CHALLENGE_TTL_S = 3600;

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

function journalFile(omcRoot: string): string {
  return join(omcRoot, 'ci-evidence', 'nonces.jsonl');
}

export function appendNonceState(omcRoot: string, nonce: string, state: NonceState, at: string): void {
  mkdirSync(join(omcRoot, 'ci-evidence'), { recursive: true, mode: 0o700 });
  appendFileSync(journalFile(omcRoot), `${JSON.stringify({ nonce, state, at })}\n`, { mode: 0o600 });
}

/** The last state written for a nonce, or undefined. A damaged journal refuses, as its nonces cannot be trusted. */
export function nonceState(omcRoot: string, nonce: string): NonceState | undefined {
  const file = journalFile(omcRoot);
  if (!existsSync(file)) return undefined;
  let state: NonceState | undefined;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line === '') continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new CiEvidenceError('ci evidence: the nonce journal is damaged');
    }
    if (!isRecord(entry) || entry.nonce !== nonce) continue;
    if (entry.state === 'issued' || entry.state === 'used') state = entry.state;
  }
  return state;
}

/** Issues a challenge for a verified bundle and journals its nonce as issued. Returns the canonical challenge text. */
export function issueChallenge(bundle: CiBundle, omcRoot: string, now: number): string {
  const issuedAt = new Date(now).toISOString();
  const challenge: Challenge = {
    v: 1,
    nonce: randomBytes(32).toString('hex'),
    artifact_sha256: bundle.artifact_sha256,
    commit: bundle.commit,
    run_id: bundle.run_id,
    attempt: bundle.attempt,
    issued_at: issuedAt,
    ttl_s: CHALLENGE_TTL_S,
  };
  appendNonceState(omcRoot, challenge.nonce, 'issued', issuedAt);
  return canonicalJson(challenge);
}
