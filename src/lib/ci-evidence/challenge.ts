/**
 * The controller challenge. OMC issues it for one evidence bundle and keeps the nonce journal: every nonce is
 * written `issued` here and `used` by the signing step, so a challenge signs once and only inside its time to live.
 */

import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, truncateSync } from 'node:fs';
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

/** The text of the journal up to its last newline. A last line without its newline is a write that did not finish: it is left out. */
function completeJournal(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, 'utf8');
  return text.slice(0, text.lastIndexOf('\n') + 1);
}

export function appendNonceState(omcRoot: string, nonce: string, state: NonceState, at: string): void {
  mkdirSync(join(omcRoot, 'ci-evidence'), { recursive: true, mode: 0o700 });
  const file = journalFile(omcRoot);
  // A torn last line is cut before the append, so the new line does not glue onto it.
  const complete = completeJournal(file);
  if (complete !== undefined && Buffer.byteLength(complete, 'utf8') !== statSync(file).size) {
    truncateSync(file, Buffer.byteLength(complete, 'utf8'));
  }
  appendFileSync(file, `${JSON.stringify({ nonce, state, at })}\n`, { mode: 0o600 });
}

/** The last state written for a nonce, or undefined. A damaged journal refuses, as its nonces cannot be trusted. */
export function nonceState(omcRoot: string, nonce: string): NonceState | undefined {
  const text = completeJournal(journalFile(omcRoot));
  if (text === undefined) return undefined;
  let state: NonceState | undefined;
  for (const line of text.split('\n')) {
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

/** The time the journal recorded for the issue of a nonce (its `at`), or undefined. Signing takes the issue time from here, not from the file. */
export function nonceIssuedAt(omcRoot: string, nonce: string): string | undefined {
  const text = completeJournal(journalFile(omcRoot));
  if (text === undefined) return undefined;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new CiEvidenceError('ci evidence: the nonce journal is damaged');
    }
    if (isRecord(entry) && entry.nonce === nonce && entry.state === 'issued' && typeof entry.at === 'string') return entry.at;
  }
  return undefined;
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
