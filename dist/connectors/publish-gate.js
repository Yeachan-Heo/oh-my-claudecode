/**
 * Publish gate: records a draft in the audit log when an owner consent file names the draft's channel and account.
 * It is a record and a consistency check, not enforcement. It does not evaluate the consent's scope or approval time,
 * cannot tell who wrote the consent file, and cannot stop a publish made with another tool. OMC never publishes.
 *
 * Audit fields (body, account, time, source map, stop conditions) follow loopx value-connectors (Apache-2.0),
 * docs/agent-reach-ops-source-map.md (publish record and content-ops drafting rules).
 */
import { z } from 'zod';
const isoTime = z.string().datetime({ offset: true });
const PublishDraftSchema = z.object({
    body: z.string().min(1),
    channel: z.string().min(1),
    account: z.string().min(1),
    sources: z.array(z.string().min(1)).min(1),
    stop_conditions: z.array(z.string().min(1)).min(1),
}).strict();
const PublishConsentSchema = z.object({
    approved_by: z.literal('owner'),
    channel: z.string().min(1),
    account: z.string().min(1),
    scope: z.string().min(1),
    approved_at: isoTime,
}).strict();
function describeIssues(error, dataVar) {
    return error.issues
        .map((issue) => `${dataVar}${issue.path.length > 0 ? `.${issue.path.join('.')}` : ''}: ${issue.message}`)
        .join(', ');
}
export function parsePublishDraft(value) {
    const result = PublishDraftSchema.safeParse(value);
    if (!result.success)
        throw new Error(`draft is invalid: ${describeIssues(result.error, 'draft')}`);
    return result.data;
}
export function parseConsent(value) {
    const result = PublishConsentSchema.safeParse(value);
    if (!result.success)
        throw new Error(`consent is invalid: ${describeIssues(result.error, 'consent')}`);
    return result.data;
}
/** The text of the first mismatch between a draft and the consent scope, or null when the consent covers the draft. */
export function consentMismatch(draft, consent) {
    if (draft.channel !== consent.channel) {
        return `consent covers channel ${consent.channel}, the draft names ${draft.channel}`;
    }
    if (draft.account !== consent.account) {
        return `consent covers account ${consent.account}, the draft names ${draft.account}`;
    }
    return null;
}
