/**
 * Publish gate: records a draft in the audit log when an owner consent file names the draft's channel and account.
 * It is a record and a consistency check, not enforcement. It does not evaluate the consent's scope or approval time,
 * cannot tell who wrote the consent file, and cannot stop a publish made with another tool. OMC never publishes.
 *
 * Audit fields (body, account, time, source map, stop conditions) follow loopx value-connectors (Apache-2.0),
 * docs/agent-reach-ops-source-map.md (publish record and content-ops drafting rules).
 */
export interface PublishDraft {
    body: string;
    channel: string;
    account: string;
    sources: string[];
    stop_conditions: string[];
}
export interface PublishConsent {
    approved_by: 'owner';
    channel: string;
    account: string;
    scope: string;
    approved_at: string;
}
export declare function parsePublishDraft(value: unknown): PublishDraft;
export declare function parseConsent(value: unknown): PublishConsent;
/** The text of the first mismatch between a draft and the consent scope, or null when the consent covers the draft. */
export declare function consentMismatch(draft: PublishDraft, consent: PublishConsent): string | null;
