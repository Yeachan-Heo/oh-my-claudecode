/**
 * Sending side of A2A: one message to an accepted peer, signed with this instance's identity. With OMC_A2A_GUARD=1 the text
 * goes through the guard before it leaves, and it travels as a sealed envelope both ways. The request goes to the peer's
 * address from the trust file; no other address is ever used.
 *
 * The peer answers SendMessage at once with the task in state working. This side then reads the task with GetTask until it
 * is no longer working, or until TASK_WAIT_MS passes. Every reply from the peer is checked against the peer's key, and with the
 * guard on, the reply is opened and checked by the guard too. A task view from the peer is used only when its ids are UUIDs and
 * its state is an A2A state. The error or refusal text a peer writes is shown only after the guard has passed it, with the guard on;
 * otherwise only the reason is shown.
 *
 * With an idempotency key the send is recorded in the effect journal (scope `a2a-<peer>`). The guard runs before the record
 * is written, so a message the guard blocks leaves no record. A replay under the same key reads the stored task and sends
 * nothing. A send with no recorded task is not sent again: its outcome is unknown. The keyed send and the cancel are tried
 * once, not ATTEMPTS times.
 */
export declare class PeerNotApprovedError extends Error {
    constructor();
}
export declare class BlockedByGuardError extends Error {
}
/** A refusal that the peer put in its own words. The tool frames it as untrusted text. */
export declare class PeerTextError extends Error {
    readonly peer: string;
    readonly detail: string;
    /** The peer decided not to take the request: HTTP 403, or a JSON-RPC error in a 2xx answer. Any other status is a failure. */
    readonly refused: boolean;
    constructor(peer: string, detail: string, 
    /** The peer decided not to take the request: HTTP 403, or a JSON-RPC error in a 2xx answer. Any other status is a failure. */
    refused: boolean);
}
/** A knock that the peer refused. The refusal stands for this card, so the caller stops knocking. */
export declare class KnockRefusedError extends Error {
}
/** The key was used before with another message. Nothing was sent. */
export declare class IdempotencyConflictError extends Error {
    constructor();
}
/** The send under this key has no recorded task. It is not sent again, so its outcome stays unknown. */
export declare class OutcomeUnknownError extends Error {
    constructor();
}
export interface A2aSendOptions {
    stateDir: string;
    peer: string;
    text: string;
    contextId?: string;
    messageId?: string;
    /** Send at most once under this key; it replaces messageId. */
    idempotencyKey?: string;
    env: NodeJS.ProcessEnv;
}
export interface A2aSendResult {
    taskId: string;
    contextId: string;
    /** The A2A task state: working, input-required (held or a question), completed, failed or canceled. */
    state: string;
    /** The reply, when the peer sent one for this state. */
    reply?: string;
    /** The error the peer gave for a failed task. */
    error?: string;
}
/**
 * The task of a key as the peer reports it now: a read, never a send. A cancel whose outcome cannot be read back is
 * `cancel_unknown`, with the task id of the key.
 */
export type StoredPeerTask = {
    kind: 'not_found';
} | {
    kind: 'refused';
} | {
    kind: 'outcome_unknown';
} | {
    kind: 'cancel_unknown';
    taskId: string;
} | ({
    kind: 'task';
} & A2aSendResult);
/**
 * Asks the instance at `address` to accept this one: a signed knock carrying this instance's card. The peer keeps it as pending
 * until its owner accepts it; a known instance gets its current status back. A refusal throws KnockRefusedError; a peer that is
 * down or fails (HTTP 5xx) or a network error throws any other error, and the caller knocks again.
 */
export declare function sendKnock(options: {
    stateDir: string;
    address: string;
    env: NodeJS.ProcessEnv;
}): Promise<string>;
/**
 * Writes C0 and C1 control characters, ESC and DEL as \xNN, so text a peer sent cannot hide or rewrite what the owner reads in a
 * terminal. Newline and tab stay as they are in a text of several lines. With `singleLine` they are written as \xNN too, for a field
 * printed on one line, so a peer cannot start a second line of output.
 */
export declare function visibleControls(text: string, options?: {
    singleLine?: boolean;
}): string;
export declare function sendA2aMessage(options: A2aSendOptions): Promise<A2aSendResult>;
/** The task a key was sent as, read from the peer. Nothing is sent; the record only gains the state the peer reports. */
export declare function readA2aTask(options: {
    stateDir: string;
    peer: string;
    idempotencyKey: string;
    env: NodeJS.ProcessEnv;
}): Promise<StoredPeerTask>;
/**
 * Ask the peer to cancel the task of a key. The cancel answer is not the confirmation: the state reported is the one read
 * after the cancel, so only a read that shows canceled is reported as canceled. When the cancel or its read fails, the
 * outcome is unknown and the task id is returned with it.
 */
export declare function cancelA2aTask(options: {
    stateDir: string;
    peer: string;
    idempotencyKey: string;
    env: NodeJS.ProcessEnv;
}): Promise<StoredPeerTask>;
