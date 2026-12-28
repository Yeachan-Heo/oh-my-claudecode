/**
 * The drift notice for a session: the text that tells the user the configuration differs from the accepted policy
 * state, or null. Read by scripts/session-start.mjs from dist/. The notice is a
 * systemMessage for the user, never model context. It is off unless OMC_POLICY_SESSION_CHECK is 1; a missing policy,
 * a missing accepted state or an unreadable file gives no notice, because a session start must not fail on it.
 */
import type { EvidenceOptions } from './evidence.js';
export declare function policyDriftNotice(cwd: string, evidence?: EvidenceOptions): string | null;
