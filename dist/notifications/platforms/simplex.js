/**
 * SimpleX Chat adapter: a WebSocket to a simplex-chat daemon started with `simplex-chat -p 5225`. Inbound messages
 * come from the daemon's events; outbound messages are `/_send` commands to contacts. Settings come from the
 * environment: OMC_SIMPLEX_ALLOWED_USERS (numeric contactIds; the sender list and the send targets),
 * OMC_SIMPLEX_GROUP_ALLOWED (group ids or `*`; groups are ignored without it) and OMC_SIMPLEX_FILES_FOLDER (the
 * daemon's --files-folder, where received files are reported relative to). Protocol shapes follow
 * plugins/platforms/simplex/adapter.py in hermes-agent (MIT).
 * Bootstrap: set at least one contactId in OMC_SIMPLEX_ALLOWED_USERS first. Sending fails without a contact, so the
 * pairing code of an unknown sender cannot reach the owner until a contact is set.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";
const PLATFORM = "simplex";
/** The daemon listens here by default; the connection stays on this machine. */
const SIMPLEX_WS_URL = "ws://127.0.0.1:5225";
/** Reconnect pauses after a failed connection, in milliseconds; the last value repeats. */
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
/** One limit for a send: opening the socket and every confirmation. The dispatcher gives all platforms 15 s together. */
const SEND_TIMEOUT_MS = 10_000;
const NO_WEBSOCKET = "WebSocket not available: SimpleX needs Node 22+, or Node 20.10+ started with --experimental-websocket";
const NUMERIC_ID = /^\d+$/;
function commaList(value) {
    return (value ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
}
export function simplexSettings(env = process.env) {
    const folder = env.OMC_SIMPLEX_FILES_FOLDER?.trim();
    return {
        filesFolder: folder ? resolve(folder) : undefined,
        groupAllowed: commaList(env.OMC_SIMPLEX_GROUP_ALLOWED),
    };
}
function record(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}
function parseFrame(raw) {
    try {
        return record(JSON.parse(raw));
    }
    catch {
        return {};
    }
}
/** Opens the daemon connection; it rejects when the signal aborts first, so no open waits without a limit. */
function openSocket(signal) {
    if (typeof WebSocket === "undefined")
        return Promise.reject(new Error(NO_WEBSOCKET));
    return new Promise((resolveOpen, reject) => {
        const socket = new WebSocket(SIMPLEX_WS_URL);
        const settle = (result) => {
            signal.removeEventListener("abort", onAbort);
            if (result instanceof Error)
                reject(result);
            else
                resolveOpen(result);
        };
        const onAbort = () => {
            settle(new Error("the SimpleX daemon did not open the connection in time"));
            socket.close();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        socket.addEventListener("open", () => settle(socket), { once: true });
        socket.addEventListener("error", () => settle(new Error("cannot reach the SimpleX daemon")), { once: true });
        socket.addEventListener("close", () => settle(new Error("the SimpleX daemon closed the connection")), {
            once: true,
        });
    });
}
function delay(ms, signal) {
    return new Promise((resolveDelay) => {
        if (signal.aborted)
            return resolveDelay();
        const timer = setTimeout(resolveDelay, ms);
        signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolveDelay();
        }, { once: true });
    });
}
let corrCounter = 0;
function nextCorrId() {
    corrCounter += 1;
    return `omc-${corrCounter}`;
}
function sourceOf(item, settings) {
    const info = record(item.chatInfo);
    if (info.type === "direct") {
        const contact = record(info.contact);
        const contactId = contact.contactId;
        if (typeof contactId !== "number" && typeof contactId !== "string")
            return undefined;
        const id = String(contactId);
        if (!NUMERIC_ID.test(id))
            return undefined;
        const name = typeof contact.localDisplayName === "string" ? contact.localDisplayName : id;
        return { chat: id, senderId: id, sender: name };
    }
    if (info.type === "group") {
        const groupId = String(record(info.groupInfo).groupId ?? "");
        const allowed = settings.groupAllowed.includes("*") || settings.groupAllowed.includes(groupId);
        if (groupId === "" || !allowed)
            return undefined;
        const member = record(record(record(item.chatItem).chatDir).groupMember);
        const memberId = typeof member.memberId === "string" ? member.memberId : "";
        if (memberId === "")
            return undefined;
        return { chat: `group:${groupId}`, senderId: memberId, sender: memberId };
    }
    return undefined;
}
/** The key of a chat item: the form an inbound message names it by, and a send reply reports it in. */
function itemKey(chat, itemId) {
    return `${chat}:${String(itemId)}`;
}
function fileSourcePath(block) {
    const path = record(block.fileSource).filePath;
    return typeof path === "string" && path !== "" ? path : undefined;
}
/**
 * The daemon reports a received file relative to its --files-folder. A path that leaves that folder is refused;
 * without the folder only an absolute path can be opened.
 */
export function simplexFilePath(reported, filesFolder) {
    if (filesFolder === undefined)
        return isAbsolute(reported) ? reported : undefined;
    const full = resolve(filesFolder, reported);
    const inside = relative(filesFolder, full);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
        return undefined;
    return full;
}
/**
 * Deliver one chat item the daemon reports. A file item waits for its download: the path is known only from the
 * completion event (or from an item that already carries it), and that call passes the path as reportedPath.
 */
async function handleChatItem(item, ctx, reportedPath) {
    const wrapper = record(item.chatItem);
    const chatDir = record(wrapper.chatDir);
    if (chatDir.type === "directSnd" || chatDir.type === "groupSnd")
        return;
    const content = record(wrapper.content);
    if (content.type !== "rcvMsgContent")
        return;
    const source = sourceOf(item, ctx.settings);
    if (!source)
        return;
    const itemId = record(wrapper.meta).itemId;
    if (typeof itemId !== "number" && typeof itemId !== "string") {
        ctx.log("WARN: SimpleX message without an item id, not delivered");
        return;
    }
    const reported = reportedPath ?? (wrapper.file === undefined ? undefined : fileSourcePath(record(wrapper.file)));
    if (wrapper.file !== undefined && reported === undefined)
        return;
    let path;
    if (reported !== undefined) {
        path = simplexFilePath(reported, ctx.settings.filesFolder);
        if (path === undefined) {
            ctx.log("WARN: SimpleX file not delivered: its path is outside OMC_SIMPLEX_FILES_FOLDER or the folder is unset");
            return;
        }
    }
    const msgContent = record(content.msgContent);
    const caption = typeof msgContent.text === "string" ? msgContent.text : "";
    const text = [caption, path].filter((part) => part !== undefined && part !== "").join(" ");
    if (text === "")
        return;
    const quoted = record(wrapper.quotedItem).itemId;
    const message = {
        platform: PLATFORM,
        chat: source.chat,
        senderId: source.senderId,
        sender: source.sender,
        messageId: itemKey(source.chat, itemId),
        // A reply that quotes a delivered message names the item that the send reply registered as its messageId.
        replyTo: typeof quoted === "number" || typeof quoted === "string" ? itemKey(source.chat, quoted) : undefined,
        text,
    };
    ctx.onMessage(message);
}
async function deliverFile(resp, ctx) {
    const item = record(resp.chatItem);
    const reported = fileSourcePath(record(record(item.chatItem).file)) ?? fileSourcePath(record(resp.rcvFileTransfer));
    if (reported === undefined)
        return;
    await handleChatItem(item, ctx, reported);
}
/** Ask the daemon to download a file, for a sender the gate allows; a refused sender's file is never fetched. */
function requestFile(resp, socket, ctx) {
    const fileId = record(resp.rcvFileTransfer).fileId;
    if (typeof fileId !== "number")
        return;
    const source = sourceOf(record(resp.chatItem), ctx.settings);
    if (!source || !ctx.allowed(source.senderId))
        return;
    socket.send(JSON.stringify({ corrId: nextCorrId(), cmd: `/freceive ${fileId}` }));
}
async function handleFrame(raw, socket, ctx) {
    const envelope = parseFrame(raw);
    const resp = typeof envelope.resp === "object" && envelope.resp !== null ? record(envelope.resp) : envelope;
    switch (resp.type) {
        case "newChatItems":
            for (const item of Array.isArray(resp.chatItems) ? resp.chatItems : []) {
                await handleChatItem(record(item), ctx);
            }
            return;
        case "newChatItem":
            await handleChatItem(resp, ctx);
            return;
        case "rcvFileDescrReady":
            requestFile(resp, socket, ctx);
            return;
        case "rcvFileComplete":
            await deliverFile(resp, ctx);
            return;
        default:
            return;
    }
}
/** Handle frames until the socket closes; the frames still being handled finish before this returns. */
async function readSession(socket, ctx, signal) {
    const pending = new Set();
    await new Promise((resolveSession) => {
        socket.addEventListener("message", (event) => {
            const task = handleFrame(String(event.data), socket, ctx).catch((error) => {
                ctx.log(`ERROR: SimpleX event failed: ${String(error)}`);
            });
            pending.add(task);
            void task.finally(() => pending.delete(task));
        });
        socket.addEventListener("close", () => resolveSession(), { once: true });
        signal.addEventListener("abort", () => socket.close(), { once: true });
    });
    await Promise.allSettled(pending);
}
/** Keep one connection to the daemon open until the signal aborts, reconnecting with a backoff after a failure. */
export async function runSimplexInbound(options) {
    const { settings, onMessage, signal, log } = options;
    if (typeof WebSocket === "undefined") {
        log(`ERROR: ${NO_WEBSOCKET}; SimpleX input is not started`);
        return;
    }
    const sleep = options.sleep ?? delay;
    // Loaded here, not at the top: inbound.ts imports the registry, which imports this module.
    const { senderAllowed } = await import("./inbound.js");
    const allowed = options.allowed ?? ((senderId) => senderAllowed(PLATFORM, senderId));
    const ctx = { settings, onMessage, log, allowed };
    let failures = 0;
    while (!signal.aborted) {
        let socket;
        try {
            socket = await openSocket(signal);
        }
        catch (error) {
            if (signal.aborted)
                return;
            log(`WARN: SimpleX connect failed: ${String(error)}`);
            await sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
            continue;
        }
        if (signal.aborted) {
            socket.close();
            return;
        }
        failures = 0;
        await readSession(socket, ctx, signal);
        if (signal.aborted)
            return;
        log("WARN: SimpleX connection closed; reconnecting");
        await sleep(RETRY_DELAYS_MS[0], signal);
    }
}
function sendCommand(contactId, text) {
    return `/_send @${contactId} json ${JSON.stringify([{ msgContent: { type: "text", text } }])}`;
}
/** The item id of the first chat item a send reply reports: newChatItems carries a list, newChatItem one item. */
function repliedItemId(resp) {
    const first = resp.type === "newChatItem" ? resp.chatItem : Array.isArray(resp.chatItems) ? resp.chatItems[0] : undefined;
    const itemId = record(record(record(first).chatItem).meta).itemId;
    return typeof itemId === "number" || typeof itemId === "string" ? String(itemId) : undefined;
}
/**
 * Resolves with the item id of the daemon's answer to the command (newChatItems or newChatItem); rejects when it answers
 * with an error type (the same corrId carries a refused command) and when the signal aborts first.
 */
function awaitReply(socket, corrId, signal) {
    return new Promise((resolveReply, reject) => {
        const finish = (error, itemId) => {
            socket.removeEventListener("message", onMessage);
            signal.removeEventListener("abort", onAbort);
            if (error)
                reject(error);
            else
                resolveReply(itemId);
        };
        const onAbort = () => finish(new Error("the SimpleX daemon did not reply in time"));
        const onMessage = (event) => {
            const frame = parseFrame(String(event.data));
            if (frame.corrId !== corrId)
                return;
            // Read the same way as handleFrame: inside resp when there is one, otherwise the frame itself.
            const resp = typeof frame.resp === "object" && frame.resp !== null ? record(frame.resp) : frame;
            const type = resp.type;
            if (type === "chatCmdError" || type === "chatError") {
                finish(new Error(`the SimpleX daemon refused the message (${type})`));
            }
            else if (type === "newChatItems" || type === "newChatItem") {
                finish(undefined, repliedItemId(resp));
            }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        socket.addEventListener("message", onMessage);
    });
}
/**
 * Send the text to each numeric contactId in OMC_SIMPLEX_ALLOWED_USERS; stops at the first failed send. The whole send
 * shares SEND_TIMEOUT_MS. The messageId is the first contact's item, in the form an inbound reply quotes.
 */
export async function sendSimplex(payload, env = process.env) {
    const fail = (error) => ({ platform: PLATFORM, success: false, error });
    const contacts = commaList(env.OMC_SIMPLEX_ALLOWED_USERS).filter((id) => NUMERIC_ID.test(id));
    if (contacts.length === 0)
        return fail("OMC_SIMPLEX_ALLOWED_USERS lists no numeric contactId");
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), SEND_TIMEOUT_MS);
    let socket;
    try {
        socket = await openSocket(deadline.signal);
        let messageId;
        for (const contactId of contacts) {
            const corrId = nextCorrId();
            socket.send(JSON.stringify({ corrId, cmd: sendCommand(contactId, payload.message) }));
            const itemId = await awaitReply(socket, corrId, deadline.signal);
            if (messageId === undefined && itemId !== undefined)
                messageId = itemKey(contactId, itemId);
        }
        return { platform: PLATFORM, success: true, messageId };
    }
    catch (error) {
        return fail(`SimpleX send failed: ${String(error)}`);
    }
    finally {
        clearTimeout(timer);
        socket?.close();
    }
}
export const simplexAdapter = {
    id: PLATFORM,
    send: (payload) => sendSimplex(payload),
    startInbound: (onMessage, signal, log) => runSimplexInbound({ settings: simplexSettings(), onMessage, signal, log }),
};
