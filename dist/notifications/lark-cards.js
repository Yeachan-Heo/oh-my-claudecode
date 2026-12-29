/**
 * Approval gates as Lark cards. An approval-request is sent as a card with approve and deny buttons. A click arrives as
 * a card.action.trigger event and decides the gate only when the app, the chat, the card, its digest, the operator, the
 * expiry and the event id all check out. The decision goes through the same path as a text reply.
 */
import { createHash } from "crypto";
import { chmodSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { patchCard, readMessage, sendCard } from "./feishu.js";
/** A card is open for one day. */
const CARD_TTL_MS = 24 * 60 * 60 * 1000;
const EVENT_ID_LIMIT = 200;
const NAME = /^[A-Za-z0-9_-]+$/;
function cardsDir(stateDir) {
    return join(stateDir, "lark", "cards");
}
function cardPath(stateDir, messageId) {
    if (!NAME.test(messageId))
        throw new Error("the card message id may hold only letters, digits, '-' and '_'");
    return join(cardsDir(stateDir), `${messageId}.json`);
}
function writeCard(stateDir, card) {
    mkdirSync(cardsDir(stateDir), { recursive: true, mode: 0o700 });
    const path = cardPath(stateDir, card.messageId);
    atomicWriteFileSync(path, `${JSON.stringify(card, null, 2)}\n`);
    chmodSync(path, 0o600);
}
/** The pending card of one message, or null when the bot did not send it. */
export function readCard(stateDir, messageId) {
    let raw;
    try {
        raw = readFileSync(cardPath(stateDir, messageId), "utf8");
    }
    catch (error) {
        if (error.code === "ENOENT")
            return null;
        throw error;
    }
    return JSON.parse(raw);
}
/** Digest of the gate a card shows. A button value that carries another digest does not decide it. */
export function approvalDigest(ref, title) {
    return createHash("sha256").update(JSON.stringify([ref.runsRoot, ref.runId, ref.activationId, title])).digest("hex").slice(0, 32);
}
/**
 * The card: a summary and two buttons. Each button carries the decision and the digest. `update_multi` lets the app
 * replace the card by a PATCH (buildResultCard), which Lark refuses otherwise.
 */
export function buildApprovalCard(options) {
    const value = (decision) => ({ kind: "approval", decision, digest: options.digest });
    // The mention is lark_md, where a `<at id=ou_x></at>` tag notifies that person. The summary stays plain_text, so its
    // own characters are never read as markup.
    const mention = options.mention ? [{ tag: "div", text: { tag: "lark_md", content: options.mention } }] : [];
    return {
        config: { update_multi: true },
        header: { template: "orange", title: { tag: "plain_text", content: options.title } },
        elements: [
            ...mention,
            { tag: "div", text: { tag: "plain_text", content: options.summary } },
            {
                tag: "action",
                actions: [
                    { tag: "button", text: { tag: "plain_text", content: "Approve" }, type: "primary", value: value("approve") },
                    { tag: "button", text: { tag: "plain_text", content: "Deny" }, type: "danger", value: value("deny") },
                ],
            },
        ],
    };
}
/** The result card that replaces the approval card once the decision is recorded. */
export function buildResultCard(decision) {
    return {
        config: { update_multi: true },
        header: { template: decision === "approved" ? "green" : "red", title: { tag: "plain_text", content: `Decision: ${decision}` } },
        elements: [{ tag: "div", text: { tag: "plain_text", content: "The decision was recorded." } }],
    };
}
/** Sends the approval card to the chat and stores the card so a click can be checked against it. Returns the message id. */
export async function sendApprovalCard(options) {
    const digest = approvalDigest(options.approvalRef, options.title);
    const messageId = await sendCard({
        domain: options.domain,
        chatId: options.chatId,
        card: buildApprovalCard({ title: options.title, summary: options.summary, mention: options.mention, digest }),
        token: options.token,
    });
    if (messageId === undefined)
        throw new Error("Lark did not return the id of the approval card");
    writeCard(options.stateDir, {
        messageId,
        appId: options.appId,
        chatId: options.chatId,
        digest,
        expiresAtMs: options.nowMs + CARD_TTL_MS,
        operators: options.operators,
        approvalRef: options.approvalRef,
        eventIds: [],
    });
    return messageId;
}
function ignored(reason) {
    return { status: "ignored", reason };
}
/** The button value of a click. lark-cli passes it as a JSON string; anything else is not a button of ours. */
function buttonValue(raw) {
    if (typeof raw !== "string")
        return null;
    try {
        const value = JSON.parse(raw);
        return typeof value === "object" && value !== null ? value : null;
    }
    catch {
        return null;
    }
}
/**
 * Checks one card.action.trigger line of `lark-cli event consume card.action.trigger` against the pending card and, when
 * everything matches, decides the gate once through `decide`. `decide` returns false when the gate did not take the
 * decision; the card then opens again and nothing is decided. Any mismatch returns "ignored" with the reason.
 */
export function handleCardAction(payload, options) {
    const click = payload;
    const eventId = click.event_id;
    if (typeof eventId !== "string" || eventId === "")
        return ignored("no event id");
    const messageId = click.message_id;
    if (typeof messageId !== "string")
        return ignored("no card");
    let card;
    try {
        card = readCard(options.stateDir, messageId);
    }
    catch {
        return ignored("unknown card");
    }
    if (card === null)
        return ignored("unknown card");
    if (card.appId !== options.appId)
        return ignored("another app");
    if (click.chat_id !== card.chatId)
        return ignored("another chat");
    const value = buttonValue(click.action_value);
    if (value === null)
        return ignored("unknown button");
    if (value.digest !== card.digest)
        return ignored("digest changed");
    const operator = click.operator_id;
    if (typeof operator !== "string" || !card.operators.includes(operator))
        return ignored("operator not listed");
    if (options.nowMs > card.expiresAtMs)
        return ignored("card expired");
    if (card.eventIds.includes(eventId))
        return ignored("repeated event");
    if (card.decided !== undefined)
        return ignored("already decided");
    const decision = value.decision === "approve" ? "approved" : value.decision === "deny" ? "denied" : null;
    if (decision === null)
        return ignored("unknown button");
    const eventIds = [...card.eventIds, eventId].slice(-EVENT_ID_LIMIT);
    // The card is closed before the gate is decided, so a repeated click finds it decided.
    writeCard(options.stateDir, { ...card, decided: decision, eventIds });
    let recorded;
    try {
        recorded = options.decide(card.approvalRef, decision);
    }
    catch (error) {
        writeCard(options.stateDir, { ...card, eventIds });
        throw error;
    }
    if (!recorded) {
        // The gate did not take the decision (an earlier one stands, or its run is gone): the card opens again
        writeCard(options.stateDir, { ...card, eventIds });
        return ignored("decision not recorded");
    }
    return { status: "decided", decision, messageId };
}
/**
 * Replaces the approval card by the result card and reads the message back. True only when the readback finds the
 * same message id; the content of the readback is not compared.
 */
export async function patchResultCard(options) {
    return replaceCard({ domain: options.domain, token: options.token, messageId: options.messageId, card: buildResultCard(options.decision) });
}
/** The card that replaces an approval card whose gate already has a decision: no buttons, the fact and the command to list the gates still waiting. */
export function buildDecidedElsewhereCard() {
    return {
        config: { update_multi: true },
        header: { template: "grey", title: { tag: "plain_text", content: "Decision already recorded" } },
        elements: [
            {
                tag: "div",
                text: { tag: "plain_text", content: "The gate already has a decision, so this click changed nothing. Gates still waiting: omc graph approvals list" },
            },
        ],
    };
}
/** Replaces an approval card whose gate already has a decision. True only when the readback finds the same message id. */
export async function patchDecidedElsewhereCard(options) {
    return replaceCard({ domain: options.domain, token: options.token, messageId: options.messageId, card: buildDecidedElsewhereCard() });
}
/** The text of a gate that no longer waits: it took no decision, so the click or the reply changed nothing. */
export const GATE_CLOSED_TEXT = "The gate no longer waits for a decision, and no decision was recorded.";
/** The card that replaces an approval card whose gate no longer waits and holds no decision: no buttons, and the fact. */
export function buildGateClosedCard() {
    return {
        config: { update_multi: true },
        header: { template: "grey", title: { tag: "plain_text", content: "Gate no longer waiting" } },
        elements: [{ tag: "div", text: { tag: "plain_text", content: GATE_CLOSED_TEXT } }],
    };
}
/** Replaces an approval card whose gate no longer waits and holds no decision. True only when the readback finds the same message id. */
export async function patchGateClosedCard(options) {
    return replaceCard({ domain: options.domain, token: options.token, messageId: options.messageId, card: buildGateClosedCard() });
}
/** Sends a card in place of a message and reads the message back; true only when the readback finds the same message id. */
async function replaceCard(options) {
    await patchCard({ domain: options.domain, messageId: options.messageId, card: options.card, token: options.token });
    const readBack = await readMessage({ domain: options.domain, messageId: options.messageId, token: options.token });
    return readBack?.messageId === options.messageId;
}
