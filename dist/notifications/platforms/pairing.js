/**
 * Pairing of an unknown chat sender. The first message from a sender that is not allowed gets a pairing code; the
 * code is sent through the adapter's send to the owner. `omc notify pair approve <platform> <code>` adds the sender to
 * the platform's allow file (0600) and drops the code. A wrong code changes nothing.
 *
 * Limits per platform: at most PAIRING_MAX_PENDING pending codes, each valid for PAIRING_WINDOW_MS; a sender gets at
 * most one pairing message per PAIRING_WINDOW_MS. A full list refuses new senders until a code expires or is approved.
 */
import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import { allowFilePath } from "./inbound.js";
import { writeSecureJson } from "./secure-json.js";
export const PAIRING_CODE_LENGTH = 6;
/** Upper-case letters and digits without the look-alikes 0, O, 1, I and L. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIRING_MAX_PENDING = 10;
/** A pending code expires, and a sender is sent at most one pairing message, within this window (milliseconds). */
export const PAIRING_WINDOW_MS = 60 * 60 * 1000;
/** Longest sender id shown to the owner. */
const MAX_SHOWN_SENDER_CHARS = 64;
export function pairingPaths(platform) {
    return {
        pendingFile: getGlobalOmcStatePath("notify", `pending-${platform}.json`),
        allowFile: allowFilePath(platform),
    };
}
function recordOf(value) {
    return typeof value === "object" && value !== null ? value : {};
}
/** Read the pending file, dropping every entry older than the window; a broken file reads as empty. */
function readPending(file, now) {
    const pending = { codes: {}, lastSent: {} };
    if (!existsSync(file))
        return pending;
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(file, "utf-8"));
    }
    catch {
        return pending;
    }
    const fresh = (at) => typeof at === "number" && now - at >= 0 && now - at < PAIRING_WINDOW_MS;
    for (const [code, entry] of Object.entries(recordOf(recordOf(parsed).codes))) {
        const { senderId, createdAt } = recordOf(entry);
        if (typeof senderId === "string" && fresh(createdAt))
            pending.codes[code] = { senderId, createdAt };
    }
    for (const [senderId, at] of Object.entries(recordOf(recordOf(parsed).lastSent))) {
        if (fresh(at))
            pending.lastSent[senderId] = at;
    }
    return pending;
}
/** The sender id as the owner sees it: characters outside a safe set become "?", and the length is capped. */
function displaySenderId(senderId) {
    return senderId.replace(/[^A-Za-z0-9._@:+-]/g, "?").slice(0, MAX_SHOWN_SENDER_CHARS);
}
function randomCode() {
    let code = "";
    for (let i = 0; i < PAIRING_CODE_LENGTH; i++)
        code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    return code;
}
/**
 * The pairing code of a sender. A sender that already has a pending code gets the same one back with created false.
 * Returns null when the platform's pending list is full or the sender was sent a pairing message within the window.
 */
export function issuePairingCode(platform, senderId, paths = pairingPaths(platform), now = Date.now()) {
    const pending = readPending(paths.pendingFile, now);
    const existing = Object.entries(pending.codes).find(([, entry]) => entry.senderId === senderId);
    if (existing)
        return { code: existing[0], created: false };
    if (Object.keys(pending.codes).length >= PAIRING_MAX_PENDING)
        return null;
    if (Object.hasOwn(pending.lastSent, senderId))
        return null;
    let code = randomCode();
    while (pending.codes[code] !== undefined)
        code = randomCode();
    pending.codes[code] = { senderId, createdAt: now };
    pending.lastSent[senderId] = now;
    writeSecureJson(paths.pendingFile, pending);
    return { code, created: true };
}
/**
 * Add the sender of a pending code to the allow file. An unknown or expired code is refused and leaves every file
 * unchanged.
 */
export function approvePairing(platform, code, paths = pairingPaths(platform), now = Date.now()) {
    const key = code.trim().toUpperCase();
    const pending = readPending(paths.pendingFile, now);
    const entry = Object.hasOwn(pending.codes, key) ? pending.codes[key] : undefined;
    if (entry === undefined)
        return { ok: false, error: `no pending pairing code ${key} for ${platform}, or it expired` };
    // A file that exists but does not parse is refused, not replaced: its senders and other keys are kept.
    const allow = readAllowFile(paths.allowFile);
    if (allow === undefined) {
        return { ok: false, error: `${paths.allowFile} does not parse; fix or remove it, then approve again` };
    }
    const allowed = [...allow.senders];
    if (!allowed.includes(entry.senderId))
        allowed.push(entry.senderId);
    writeSecureJson(paths.allowFile, { ...allow.rest, senders: allowed });
    delete pending.codes[key];
    writeSecureJson(paths.pendingFile, pending);
    return { ok: true, senderId: entry.senderId };
}
/** The allow file's senders and its other keys; undefined when the file exists but does not parse. */
function readAllowFile(file) {
    if (!existsSync(file))
        return { senders: [], rest: {} };
    try {
        const { senders, ...rest } = recordOf(JSON.parse(readFileSync(file, "utf-8")));
        return { senders: Array.isArray(senders) ? senders.filter((item) => typeof item === "string") : [], rest };
    }
    catch {
        return undefined;
    }
}
/** Forget a code that was not delivered, and the sender's last-sent mark, so the sender can ask again. */
function discardPairingCode(paths, code, senderId, now) {
    const pending = readPending(paths.pendingFile, now);
    delete pending.codes[code];
    delete pending.lastSent[senderId];
    writeSecureJson(paths.pendingFile, pending);
}
/**
 * Send the pairing code for a sender that is not allowed. A repeat within the window, or a full pending list, returns
 * null so an unknown sender cannot flood the owner.
 */
export async function requestPairing(adapter, senderId, paths = pairingPaths(adapter.id), now = Date.now()) {
    if (adapter.allowsPairing === false)
        return null;
    const issued = issuePairingCode(adapter.id, senderId, paths, now);
    if (issued === null || !issued.created)
        return null;
    const { code } = issued;
    let result;
    try {
        result = await adapter.send({
            event: "ask-user-question",
            sessionId: "pairing",
            message: `Pairing code for ${adapter.id} sender ${displaySenderId(senderId)}: ${code}. Approve with: omc notify pair approve ${adapter.id} ${code}`,
            timestamp: new Date().toISOString(),
        });
    }
    catch (error) {
        discardPairingCode(paths, code, senderId, now);
        throw error;
    }
    if (!result.success)
        discardPairingCode(paths, code, senderId, now);
    return result;
}
