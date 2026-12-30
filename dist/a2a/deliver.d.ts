/**
 * Delivery of one message to a remote A2A agent, with an idempotency key.
 *
 * The send is recorded in the effect journal before the request leaves (scope `a2a-<agent>-<card url hash>`, key =
 * the caller's idempotency key). A replay with the same key never starts a second task: it reads the stored task with the get
 * method, or resends the same messageId only when the card declares that the agent deduplicates by messageId. A
 * timeout or a lost answer is outcome_unknown, and nothing is resent blindly. The journal keeps hashes only.
 *
 * Design source: qwen-code (Apache-2.0), agent service collaboration notes of 2026-09-09: accept record before the
 * send, timeout as unknown outcome, no blind retry, remote completion kept apart from local completion.
 */
import type { A2aAgentEntry } from './registry.js';
export type DeliverStatus = 'accepted' | 'queued' | 'running' | 'input_required' | 'result_ready' | 'unclosed' | 'failed' | 'canceled' | 'outcome_unknown' | 'idempotency_conflict' | 'a2a_url_not_https' | 'cross_origin_redirect';
export interface DeliverInput {
    agent: A2aAgentEntry;
    message: string;
    idempotencyKey: string;
    contextId?: string;
    stateDir: string;
    env?: NodeJS.ProcessEnv;
}
export interface DeliverResult {
    status: DeliverStatus;
    taskId?: string;
}
/** Status of a key that was never recorded: nothing was sent under it. */
export interface StoredDeliveryResult {
    status: DeliverStatus | 'not_found';
    taskId?: string;
}
export interface StoredDeliveryInput {
    agent: A2aAgentEntry;
    idempotencyKey: string;
    stateDir: string;
    env?: NodeJS.ProcessEnv;
}
export declare function deliverOnce(input: DeliverInput): Promise<DeliverResult>;
/** The status of the task stored under a key, read from the remote agent. Never sends the message. */
export declare function deliveryStatus(input: StoredDeliveryInput): Promise<StoredDeliveryResult>;
/**
 * Ask the remote agent to cancel the stored task. The cancel answer is not the confirmation: the state reported is the
 * one read after the cancel, so only a read that shows canceled is reported as canceled.
 */
export declare function cancelDelivery(input: StoredDeliveryInput): Promise<StoredDeliveryResult>;
/**
 * The journal scope of a registry agent: its name and the address its card names. One name at two addresses is two
 * agents, so a key sent to one never reads or blocks the task of the other.
 */
export declare function scopeOf(agent: A2aAgentEntry, endpoint: string): string;
