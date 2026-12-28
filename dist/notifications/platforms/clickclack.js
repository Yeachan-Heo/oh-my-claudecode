/**
 * ClickClack adapter. Inbound: the realtime socket of OMC_CLICKCLACK_URL for the workspace OMC_CLICKCLACK_WORKSPACE,
 * opened with the bot token in the Authorization header. A message.created or thread.reply_created event carries the
 * message; the bot's own messages are dropped and the sender gate applies. Outbound: the message is posted to the channel
 * OMC_CLICKCLACK_HOME_CHANNEL through the REST API, as the reference client does; the socket is inbound only.
 * Settings: OMC_CLICKCLACK_URL, OMC_CLICKCLACK_TOKEN, OMC_CLICKCLACK_WORKSPACE, OMC_CLICKCLACK_BOT_USER_ID (optional),
 * OMC_CLICKCLACK_HOME_CHANNEL.
 */
import { openWebSocket } from "./ws-client.js";
const RETRY_MS = 5000;
const REQUEST_TIMEOUT_MS = 10_000;
export function clickclackSettings(env = process.env) {
    return {
        baseUrl: env.OMC_CLICKCLACK_URL?.trim().replace(/\/+$/, "") || undefined,
        token: env.OMC_CLICKCLACK_TOKEN?.trim() || undefined,
        workspace: env.OMC_CLICKCLACK_WORKSPACE?.trim() || undefined,
        botUserId: env.OMC_CLICKCLACK_BOT_USER_ID?.trim() || undefined,
        homeChannel: env.OMC_CLICKCLACK_HOME_CHANNEL?.trim() || undefined,
    };
}
function text(value) {
    return typeof value === "string" ? value : "";
}
/** The inbound message of one realtime event, or null for an event that is not a new message to answer. */
export function clickclackInbound(eventText, botUserId) {
    const event = JSON.parse(eventText);
    if (event.type !== "message.created" && event.type !== "thread.reply_created")
        return null;
    const message = event.payload?.message ?? event.payload;
    if (!message)
        return null;
    const id = text(message.id);
    const body = text(message.body).trim();
    const author = text(message.author_id);
    const chat = text(message.channel_id) || text(message.direct_conversation_id);
    if (id === "" || body === "" || author === "" || chat === "")
        return null;
    if (botUserId !== undefined && author === botUserId)
        return null;
    const name = text(message.author?.display_name) || text(message.author?.name) || author;
    return { platform: "clickclack", chat, senderId: author, sender: name, messageId: id, text: body };
}
/** Keeps one realtime connection open until the signal aborts; a closed connection is reopened after RETRY_MS. */
export async function runClickClackInbound(options) {
    const { settings, onMessage, signal, log, senderAllowed } = options;
    const url = new URL(`${settings.baseUrl}/api/realtime/ws`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("workspace_id", settings.workspace);
    while (!signal.aborted) {
        await new Promise((resolve) => {
            openWebSocket({
                url: url.toString(),
                headers: { Authorization: `Bearer ${settings.token}` },
                connect: options.connect,
                signal,
                onMessage: (eventText) => {
                    let message;
                    try {
                        message = clickclackInbound(eventText, settings.botUserId);
                    }
                    catch {
                        log("WARN: ClickClack event skipped: not JSON");
                        return;
                    }
                    if (message && senderAllowed(message.senderId))
                        void onMessage(message);
                },
                onClose: resolve,
            }).then(() => undefined, (error) => {
                log(`WARN: ClickClack socket failed: ${String(error)}`);
                resolve();
            });
        });
        if (signal.aborted)
            return;
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, RETRY_MS);
            signal.addEventListener("abort", () => {
                clearTimeout(timer);
                resolve();
            }, { once: true });
        });
    }
}
/** Posts the notification to the home channel. */
export async function sendClickClack(payload, env = process.env, fetchImpl = fetch) {
    const { baseUrl, token, homeChannel } = clickclackSettings(env);
    if (!baseUrl || !token || !homeChannel) {
        return {
            platform: "clickclack",
            success: false,
            error: "OMC_CLICKCLACK_URL, OMC_CLICKCLACK_TOKEN and OMC_CLICKCLACK_HOME_CHANNEL must be set",
        };
    }
    try {
        const response = await fetchImpl(`${baseUrl}/api/channels/${encodeURIComponent(homeChannel)}/messages`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ body: payload.message, body_format: "markdown" }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) {
            return { platform: "clickclack", success: false, error: `ClickClack send failed: HTTP ${response.status}` };
        }
    }
    catch (error) {
        return { platform: "clickclack", success: false, error: `ClickClack send failed: ${String(error)}` };
    }
    return { platform: "clickclack", success: true };
}
export const clickclackAdapter = {
    id: "clickclack",
    send: (payload) => sendClickClack(payload),
    async startInbound(onMessage, signal, log) {
        const settings = clickclackSettings();
        if (!settings.baseUrl || !settings.token || !settings.workspace) {
            log("ERROR: ClickClack listener not started: OMC_CLICKCLACK_URL, OMC_CLICKCLACK_TOKEN and OMC_CLICKCLACK_WORKSPACE are required");
            return;
        }
        // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
        const { senderAllowed } = await import("./inbound.js");
        await runClickClackInbound({
            settings: { ...settings, baseUrl: settings.baseUrl, token: settings.token, workspace: settings.workspace },
            onMessage,
            signal,
            log,
            senderAllowed: (senderId) => senderAllowed("clickclack", senderId),
        });
    },
};
