/** A claim held for a send still in progress counts as taken for this long; an older one belonged to a process that stopped. */
export declare const CLAIM_EXPIRY_MS: number;
/**
 * `claimed`: the id was free and is now pending for the caller. `delivered`: it was delivered before.
 * `busy`: another caller holds it pending and that claim has not expired.
 */
export type ClaimResult = 'claimed' | 'delivered' | 'busy';
/**
 * Claims an event id across processes. The polling daemon and the webhook
 * listener both report the same transition; the first claim sends it.
 */
export declare function claimEventId(eventId: string, dir?: string, nowMs?: number): ClaimResult;
/** Marks a claimed id as delivered, so later observations of the same transition are duplicates. */
export declare function recordEventDelivered(eventId: string, dir?: string, nowMs?: number): void;
/** Forgets a claim whose send failed, so the next observation can send it again. */
export declare function releaseEventId(eventId: string, dir?: string, nowMs?: number): void;
