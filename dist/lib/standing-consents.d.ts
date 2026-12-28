/**
 * Standing consents: an advance approval, given by the user in a terminal, of one exact Bash command, one edited path or
 * one WebFetch host, with a use limit and an optional expiry. Protocol: decision-scope-v0 (Apache-2.0,
 * docs/reference/protocols/decision-scope-v0.md in loopx). This is an independent implementation of the scope and record
 * rules; the use counter is an addition of this implementation.
 *
 * The log is consents.jsonl in the Claude config directory, never in a project: the host accepts edits in the working
 * directory without a prompt in acceptEdits mode, so a log there could be written by the model. A record is one JSON line:
 *   grant  {type, id, kind, granularity, scope_key, max_uses, expires_at?, ts}
 *   revoke {type, id, ts}                     (id of a grant)
 *   use    {type, id, ts, command_hash}       (id of a grant)
 * A scope is active when its latest grant or revoke by ts is a grant, the grant has not expired and fewer than max_uses
 * uses are recorded for it. Two records with the same latest ts that disagree make the scope a conflict: no consent.
 * Lines that do not read as a record are ignored.
 */
export type ConsentKind = 'bash' | 'edit' | 'webfetch';
export type ConsentGranularity = 'project' | 'global';
export type ConsentStatus = 'active' | 'exhausted' | 'expired' | 'revoked' | 'conflict' | 'superseded';
export interface ConsentGrant {
    type: 'grant';
    id: string;
    kind: ConsentKind;
    granularity: ConsentGranularity;
    scope_key: string;
    max_uses: number;
    expires_at?: string;
    ts: string;
}
export interface ConsentListEntry {
    grant: ConsentGrant;
    status: ConsentStatus;
    uses: number;
}
export declare function consentsLogPath(): string;
export declare function projectRootOf(directory: string): string;
export declare function grantConsent(input: {
    kind: ConsentKind;
    subject: string;
    granularity: ConsentGranularity;
    projectRoot: string;
    maxUses: number;
    expiresAt?: Date;
    now: Date;
}): ConsentGrant;
export declare function revokeConsent(id: string, now: Date): boolean;
export declare function listConsents(now: Date): ConsentListEntry[];
export declare function consentSubject(grant: ConsentGrant): string;
export declare function consumeConsent(input: {
    kind: ConsentKind;
    subject: string;
    projectRoot: string;
    now: Date;
}): ConsentGrant | null;
