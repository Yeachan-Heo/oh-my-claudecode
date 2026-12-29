/**
 * Approval gates as Lark cards. An approval-request is sent as a card with approve and deny buttons. A click arrives as
 * a card.action.trigger event and decides the gate only when the app, the chat, the card, its digest, the operator, the
 * expiry and the event id all check out. The decision goes through the same path as a text reply.
 */
import { type FeishuDomain } from "./feishu.js";
export interface ApprovalRef {
    runsRoot: string;
    runId: string;
    activationId: string;
}
export type ApprovalDecision = "approved" | "denied";
/** A card the bot sent and that still waits for its decision. */
export interface PendingCard {
    messageId: string;
    appId: string;
    chatId: string;
    digest: string;
    expiresAtMs: number;
    operators: string[];
    approvalRef: ApprovalRef;
    decided?: ApprovalDecision;
    /** Event ids already handled for this card; a repeated event is not a second decision */
    eventIds: string[];
}
export type CardOutcome = {
    status: "decided";
    decision: ApprovalDecision;
    messageId: string;
} | {
    status: "ignored";
    reason: string;
};
/** The pending card of one message, or null when the bot did not send it. */
export declare function readCard(stateDir: string, messageId: string): PendingCard | null;
/** Digest of the gate a card shows. A button value that carries another digest does not decide it. */
export declare function approvalDigest(ref: ApprovalRef, title: string): string;
/**
 * The card: a summary and two buttons. Each button carries the decision and the digest. `update_multi` lets the app
 * replace the card by a PATCH (buildResultCard), which Lark refuses otherwise.
 */
export declare function buildApprovalCard(options: {
    title: string;
    summary: string;
    mention?: string;
    digest: string;
}): Record<string, unknown>;
/** The result card that replaces the approval card once the decision is recorded. */
export declare function buildResultCard(decision: ApprovalDecision): Record<string, unknown>;
/** Sends the approval card to the chat and stores the card so a click can be checked against it. Returns the message id. */
export declare function sendApprovalCard(options: {
    stateDir: string;
    domain: FeishuDomain;
    token: string;
    appId: string;
    chatId: string;
    operators: string[];
    approvalRef: ApprovalRef;
    title: string;
    summary: string;
    mention?: string;
    nowMs: number;
}): Promise<string>;
/**
 * Checks one card.action.trigger line of `lark-cli event consume card.action.trigger` against the pending card and, when
 * everything matches, decides the gate once through `decide`. `decide` returns false when the gate did not take the
 * decision; the card then opens again and nothing is decided. Any mismatch returns "ignored" with the reason.
 */
export declare function handleCardAction(payload: unknown, options: {
    stateDir: string;
    /** The app whose cards this consumer reads; the card record names the app that sent the card */
    appId: string;
    nowMs: number;
    decide: (ref: ApprovalRef, decision: ApprovalDecision) => boolean;
}): CardOutcome;
/**
 * Replaces the approval card by the result card and reads the message back. True only when the readback finds the
 * same message id; the content of the readback is not compared.
 */
export declare function patchResultCard(options: {
    domain: FeishuDomain;
    token: string;
    messageId: string;
    decision: ApprovalDecision;
}): Promise<boolean>;
/** The card that replaces an approval card whose gate already has a decision: no buttons, the fact and the command to list the gates still waiting. */
export declare function buildDecidedElsewhereCard(): Record<string, unknown>;
/** Replaces an approval card whose gate already has a decision. True only when the readback finds the same message id. */
export declare function patchDecidedElsewhereCard(options: {
    domain: FeishuDomain;
    token: string;
    messageId: string;
}): Promise<boolean>;
/** The text of a gate that no longer waits: it took no decision, so the click or the reply changed nothing. */
export declare const GATE_CLOSED_TEXT = "The gate no longer waits for a decision, and no decision was recorded.";
/** The card that replaces an approval card whose gate no longer waits and holds no decision: no buttons, and the fact. */
export declare function buildGateClosedCard(): Record<string, unknown>;
/** Replaces an approval card whose gate no longer waits and holds no decision. True only when the readback finds the same message id. */
export declare function patchGateClosedCard(options: {
    domain: FeishuDomain;
    token: string;
    messageId: string;
}): Promise<boolean>;
