/**
 * Zalo personal-account adapter over zca-js, an unofficial client for the personal Zalo API. It is optional: the package
 * is an optionalDependency and is loaded only when OMC_ZALO_PERSONAL=1. The session credentials are kept under
 * OMC_ZALO_PERSONAL_AUTH_DIR (default: the OMC state directory); the first run pairs with a QR code, written to pairing-qr.png
 * in that directory (owner-only) and logged by path. Inbound: user and group messages with text, from any sender; the
 * listener's sender gate and pairing decide who gets an answer. Outbound: text to OMC_ZALO_PERSONAL_HOME_CHANNEL
 * (a thread id), with the thread type set by OMC_ZALO_PERSONAL_HOME_TYPE ("user" or "group", default "user").
 * zca-js is not an official Zalo API; the account can be restricted for automation, and this is stated in the setup notes.
 */
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { removePairingQr, writePairingQr } from "./pairing-qr.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
export function zaloPersonalSettings(env = process.env) {
    const type = env.OMC_ZALO_PERSONAL_HOME_TYPE?.trim().toLowerCase();
    return {
        authDir: env.OMC_ZALO_PERSONAL_AUTH_DIR?.trim() || getGlobalOmcStatePath("notify", "zalo-personal"),
        homeChannel: env.OMC_ZALO_PERSONAL_HOME_CHANNEL?.trim() || undefined,
        homeType: type === "group" ? "group" : "user",
    };
}
const QR_GENERATED = 0;
const QR_EXPIRED = 1;
const QR_DECLINED = 3;
const QR_GOT_LOGIN_INFO = 4;
/** The inbound message of one zca-js message event, or null for own messages and non-text content. */
export function zaloPersonalInbound(raw) {
    if (raw.isSelf === true)
        return null;
    const threadId = typeof raw.threadId === "string" ? raw.threadId : "";
    const messageId = typeof raw.data?.msgId === "string" ? raw.data.msgId : "";
    const content = raw.data?.content;
    const text = typeof content === "string" ? content.trim() : "";
    const sender = typeof raw.data?.uidFrom === "string" ? raw.data.uidFrom : "";
    if (threadId === "" || messageId === "" || text === "" || sender === "")
        return null;
    const name = typeof raw.data?.dName === "string" && raw.data.dName !== "" ? raw.data.dName : sender;
    return { platform: "zalo-personal", chat: threadId, senderId: sender, sender: name, messageId, text };
}
// The specifier is a variable so the compiler does not need the optional package's types; the shape is ZcaModule.
const ZCA_PACKAGE = "zca-js";
async function loadZca() {
    try {
        return (await import(ZCA_PACKAGE));
    }
    catch (error) {
        throw new Error(`the zca-js package is not installed (optionalDependency): ${String(error)}`);
    }
}
/** The stored login credentials: a file under the auth directory, written with owner-only permissions. */
function credentialsFile(settings) {
    return join(settings.authDir, "credentials.json");
}
/** The pairing QR code: written while a pairing waits for the scan, removed when the pairing ends. */
function qrCodeFile(settings) {
    return join(settings.authDir, "pairing-qr.png");
}
/** Resolves undefined when the signal aborts, or at once when it has already aborted. */
function stoppedBy(signal) {
    return new Promise((resolve) => {
        if (signal.aborted)
            resolve(undefined);
        else
            signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
}
/**
 * Pairs by QR code once and stores the credentials that the login event reports. A scan declined in the app stops the
 * pairing, which rejects. An abort stops it at any point: before the first code, while a code waits for the scan and
 * between an expired code and the next one. The abort removes the QR file; a code that arrives after it is refused and
 * writes no file.
 */
async function pair(settings, zca, log, signal) {
    if (signal.aborted)
        throw new Error("pairing aborted");
    const zalo = new zca.Zalo({});
    const qrFile = qrCodeFile(settings);
    let credentials;
    let actions;
    const onAbort = () => {
        removePairingQr(qrFile);
        actions?.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
        const login = zalo.loginQR({}, (event) => {
            actions = event.actions ?? actions;
            if (signal.aborted) {
                event.actions?.abort();
                return;
            }
            if (event.type === QR_GENERATED && event.data && "image" in event.data) {
                writePairingQr(qrFile, Buffer.from(event.data.image, "base64"));
                log(`Zalo personal: scan the QR code in ${qrFile} with the Zalo app to pair this session`);
            }
            if (event.type === QR_EXPIRED) {
                log("Zalo personal: the QR code expired; requesting a new one");
                event.actions?.retry();
            }
            if (event.type === QR_DECLINED) {
                log("Zalo personal: the scan was declined in the Zalo app; pairing stopped, start the pairing again");
                event.actions?.abort();
            }
            if (event.type === QR_GOT_LOGIN_INFO && event.data && !("image" in event.data))
                credentials = event.data;
        });
        // The wait ends at the abort itself: zca-js sends no code before its first request is answered, and the actions of
        // an expired code are already settled, so no event is guaranteed to come after an abort.
        const api = await Promise.race([login, stoppedBy(signal)]);
        if (!api || signal.aborted)
            throw new Error("pairing aborted");
        if (!credentials)
            throw new Error("Zalo login did not report credentials");
        const file = credentialsFile(settings);
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, JSON.stringify(credentials), { mode: 0o600 });
        return api;
    }
    finally {
        signal.removeEventListener("abort", onAbort);
        removePairingQr(qrFile);
    }
}
/** Logs in from the stored credentials, without a QR scan. */
async function loginWithStored(settings, zca) {
    const stored = JSON.parse(readFileSync(credentialsFile(settings), "utf-8"));
    return new zca.Zalo({}).login(stored);
}
export async function runZaloPersonalInbound(options) {
    const { settings, onMessage, signal, log } = options;
    const zca = await (options.loadModule ?? loadZca)();
    // A session without stored credentials is paired first: the QR code is requested and the scan is logged.
    let api;
    try {
        api = existsSync(credentialsFile(settings)) ? await loginWithStored(settings, zca) : await pair(settings, zca, log, signal);
    }
    catch (error) {
        // The abort rejects the pairing; that is a stop, not a failure.
        if (signal.aborted)
            return;
        throw error;
    }
    // An 'error' event with no listener is thrown by the emitter and would end the daemon; the error is logged instead.
    api.listener.on("error", (error) => log(`WARN: Zalo personal listener error: ${String(error)}`));
    api.listener.on("message", (payload) => {
        const message = zaloPersonalInbound(payload);
        if (message)
            void onMessage(message);
    });
    api.listener.start({ retryOnClose: true });
    signal.addEventListener("abort", () => api.listener.stop(), { once: true });
    await new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}
/** Sends the notification to the home thread through a logged-in session. */
export async function sendZaloPersonal(payload, env = process.env, loadModule = loadZca) {
    const settings = zaloPersonalSettings(env);
    if (!settings.homeChannel) {
        return { platform: "zalo-personal", success: false, error: "OMC_ZALO_PERSONAL_HOME_CHANNEL must be set" };
    }
    if (!existsSync(credentialsFile(settings))) {
        return { platform: "zalo-personal", success: false, error: "Zalo personal is not paired; run the QR login first" };
    }
    try {
        const zca = await loadModule();
        const api = await loginWithStored(settings, zca);
        const type = settings.homeType === "group" ? zca.ThreadType.Group : zca.ThreadType.User;
        await api.sendMessage(payload.message, settings.homeChannel, type);
        return { platform: "zalo-personal", success: true };
    }
    catch (error) {
        return { platform: "zalo-personal", success: false, error: `Zalo personal send failed: ${String(error)}` };
    }
}
export const zaloPersonalAdapter = {
    id: "zalo-personal",
    send: (payload) => sendZaloPersonal(payload),
    async startInbound(onMessage, signal, log) {
        await runZaloPersonalInbound({ settings: zaloPersonalSettings(), onMessage, signal, log });
    },
};
