/**
 * Delivery claims: a record on disk before an outbound effect, so that a restart cannot send the same segment twice.
 *
 * Each key moves through claimed -> sending -> sent. A claim with no send started is replayed once after a restart.
 * A send that was started but never confirmed becomes unknown, and an unknown key is never sent again: the process
 * may have stopped after the effect, and a second send would duplicate it.
 */
export type ClaimStatus = "claimed" | "sending" | "sent" | "unknown";
export interface ClaimStore {
    /** The claims file: `<state>/channels/<adapter>/<account>/claims.json` */
    readonly path: string;
}
export type DeliveryResult = {
    outcome: "sent";
} | {
    outcome: "already-sent";
} | {
    outcome: "unknown";
    error?: string;
};
/** Opens the claims of one adapter account. Creates nothing until a claim is written. */
export declare function openClaimStore(stateRoot: string, adapter: string, account: string): ClaimStore;
/** Current status of a key, or undefined when no claim was written for it. */
export declare function claimStatus(store: ClaimStore, key: string): ClaimStatus | undefined;
/** Writes the claim for a key before any effect. Keeps an existing claim as it is. */
export declare function claimDelivery(store: ClaimStore, key: string): void;
/** Records that the effect is about to run. Must be written before the effect, and only from `claimed`. */
export declare function markSending(store: ClaimStore, key: string): void;
/** Records that the effect was confirmed. Only from `sending`. */
export declare function markSent(store: ClaimStore, key: string): void;
/**
 * Sends a key at most once. The effect runs only from a claim with no send started. A key whose send was started
 * but not confirmed, or whose effect threw, is marked unknown and is not sent again.
 */
export declare function deliver(store: ClaimStore, key: string, effect: () => void): DeliveryResult;
/** `deliver` for an effect that returns a promise, such as a network send. Same states and same guarantees. */
export declare function deliverAsync(store: ClaimStore, key: string, effect: () => Promise<void>): Promise<DeliveryResult>;
