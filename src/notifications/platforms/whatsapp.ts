/**
 * WhatsApp adapter over Baileys, an unofficial multi-device client. It is optional: the package is an optionalDependency
 * and is loaded only when OMC_WHATSAPP=1. The session is stored under OMC_WHATSAPP_AUTH_DIR (default: the OMC state
 * directory). A session without credentials pairs by QR code: the code is drawn with text blocks to pairing-qr.txt in
 * that directory (owner-only) and the log names the path; the file is removed when the connection opens or closes. Inbound:
 * text messages from one-to-one chats, handed to the listener, whose sender gate and pairing decide who gets an answer.
 * Group, status, broadcast and newsletter messages are dropped: their author is not someone who wrote to the bot, and a
 * pairing code must not be sent for that author.
 * Outbound: text to OMC_WHATSAPP_HOME_CHANNEL (a JID such as 15551234567@s.whatsapp.net or a group JID).
 * Baileys is not an official WhatsApp API; the account can be restricted for automation. The adapter neither connects
 * nor sends until the owner has accepted that risk with `omc setup whatsapp --accept-ban-risk` (whatsapp-consent.ts).
 *
 * Limit of sending: a send opens a second socket on the same auth directory. Baileys maps the stream "conflict" to
 * connectionReplaced (440), so while the send socket is open the inbound socket is replaced and closed. The inbound
 * side then reconnects after a pause, which replaces the send socket if it is still open. Inbound is down for that
 * pause. This is read from the Baileys 7.0.0-rc14 source and was not checked on a live account. The adapter adds no
 * IPC between the send and the listener; the limit is documented in docs/NOTIFICATIONS.md.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { removePairingQr, writePairingQr } from "./pairing-qr.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import { WHATSAPP_NOT_ACCEPTED, whatsAppBanRiskAccepted } from "../whatsapp-consent.js";

const OPEN_TIMEOUT_MS = 30_000;
const QR_FILE = "pairing-qr.txt";
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
// A connection must stay open this long before a close restarts the reconnect pause from one second.
const STABLE_CONNECTION_MS = 60_000;
/** Longest text sent in one WhatsApp message; longer text is sent as several messages. */
export const WHATSAPP_MAX_TEXT_CHARS = 4096;

export interface WhatsAppSettings {
  authDir: string;
  homeChannel?: string;
}

export function whatsAppSettings(env: NodeJS.ProcessEnv = process.env): WhatsAppSettings {
  return {
    authDir: env.OMC_WHATSAPP_AUTH_DIR?.trim() || getGlobalOmcStatePath("notify", "whatsapp-auth"),
    homeChannel: env.OMC_WHATSAPP_HOME_CHANNEL?.trim() || undefined,
  };
}

/** The Baileys surface the adapter uses. Typed here so this module needs no compile-time import of the package. */
export interface BaileysModule {
  makeWASocket(options: Record<string, unknown>): BaileysSocket;
  useMultiFileAuthState(folder: string): Promise<{ state: unknown; saveCreds: () => Promise<void> }>;
  DisconnectReason: {
    loggedOut: number;
    restartRequired: number;
    connectionReplaced: number;
    forbidden: number;
    multideviceMismatch: number;
  };
}

export interface BaileysSocket {
  ev: { on(event: string, listener: (payload: unknown) => void): void; removeAllListeners(event: string): void };
  sendMessage(jid: string, content: { text: string }): Promise<unknown>;
  end(reason?: unknown): void;
}

interface RawWhatsAppMessage {
  key?: { remoteJid?: unknown; fromMe?: unknown; id?: unknown };
  message?: { conversation?: unknown; extendedTextMessage?: { text?: unknown } };
  pushName?: unknown;
}

interface ConnectionUpdate {
  connection?: unknown;
  qr?: unknown;
  lastDisconnect?: { error?: { output?: { statusCode?: number } } };
}

/** How one socket ended: whether it stayed open long enough to be stable, and the close code when it closed on its own. */
interface ConnectionEnd {
  stable: boolean;
  statusCode?: number;
}

/**
 * One-to-one chats: a phone number (s.whatsapp.net), a privacy identifier (lid) or a hosted address (hosted, hosted.lid).
 * A group (g.us), status (status@broadcast), broadcast list or newsletter names another author in the message, so it would
 * make that author a pairing candidate.
 */
function isDirectChat(jid: string): boolean {
  return ["@s.whatsapp.net", "@lid", "@hosted", "@hosted.lid"].some((suffix) => jid.endsWith(suffix));
}

/** The inbound message of one Baileys message, or null for own messages, non-text content and chats other than one-to-one. */
export function whatsAppInbound(raw: RawWhatsAppMessage): InboundMessage | null {
  if (!raw.key || raw.key.fromMe === true) return null;
  const jid = typeof raw.key.remoteJid === "string" ? raw.key.remoteJid : "";
  const id = typeof raw.key.id === "string" ? raw.key.id : "";
  const text =
    typeof raw.message?.conversation === "string"
      ? raw.message.conversation
      : typeof raw.message?.extendedTextMessage?.text === "string"
        ? raw.message.extendedTextMessage.text
        : "";
  if (jid === "" || !isDirectChat(jid) || id === "" || text.trim() === "") return null;
  const sender = jid.replace(/:\d+@/, "@");
  return {
    platform: "whatsapp",
    chat: jid,
    senderId: sender,
    sender: typeof raw.pushName === "string" && raw.pushName !== "" ? raw.pushName : sender,
    messageId: id,
    text: text.trim(),
  };
}

// The specifier is a variable so the compiler does not need the optional package's types; the shape is BaileysModule.
const BAILEYS_PACKAGE = "baileys";

async function loadBaileys(): Promise<BaileysModule> {
  try {
    return (await import(BAILEYS_PACKAGE)) as BaileysModule;
  } catch (error) {
    throw new Error(`the baileys package is not installed (optionalDependency): ${String(error)}`);
  }
}

/** The pause before a reconnect after `failures` failed connections in a row: 1 s, 2 s, 4 s, ... capped at one minute. */
export function whatsAppReconnectDelay(failures: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** failures);
}

/** Detaches this adapter's listeners from a socket and closes it, so a replaced socket does nothing further. */
function closeSocket(socket: BaileysSocket): void {
  for (const event of ["connection.update", "messages.upsert", "creds.update"]) socket.ev.removeAllListeners(event);
  socket.end();
}

const QR_PACKAGE = "qrcode-terminal";

/** Draws a QR code with text blocks, so that it can be scanned from any terminal that prints the file. */
async function renderQrText(data: string): Promise<string> {
  const { default: qr } = (await import(QR_PACKAGE)) as {
    default: { generate(input: string, options: { small: boolean }, callback: (text: string) => void): void };
  };
  return new Promise((resolve) => qr.generate(data, { small: true }, resolve));
}

/** Runs the credential writes in order. A failed write is reported: a rejection nobody handles would end the process. */
function credentialWriter(saveCreds: () => Promise<void>, onError: (error: unknown) => void) {
  let pending = Promise.resolve();
  return {
    save: (): void => {
      pending = pending.then(saveCreds).catch(onError);
    },
    settled: (): Promise<void> => pending,
  };
}

/** Resolves after `ms`, or at once when the signal aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Opens one socket and routes its messages to onMessage. Resolves when it closes, or closes it when the signal aborts. */
async function connectOnce(
  baileys: BaileysModule,
  settings: WhatsAppSettings,
  onMessage: InboundHandler,
  signal: AbortSignal,
  log: (message: string) => void,
  renderQr: (data: string) => Promise<string>,
): Promise<ConnectionEnd> {
  const { state, saveCreds } = await baileys.useMultiFileAuthState(settings.authDir);
  const socket = baileys.makeWASocket({ auth: state });
  const qrFile = join(settings.authDir, QR_FILE);
  const credentials = credentialWriter(saveCreds, (error) => log(`ERROR: WhatsApp credentials were not saved: ${String(error)}`));
  let qrLogged = false;
  // The code that waits for a scan. A drawing that ends after the code was replaced, scanned or stopped is not written.
  let waiting: string | undefined;
  const showQr = async (qr: string): Promise<void> => {
    waiting = qr;
    try {
      const drawn = await renderQr(qr);
      if (waiting !== qr) return;
      writePairingQr(qrFile, drawn);
      if (!qrLogged) log(`WhatsApp is not paired: print ${qrFile} in a terminal and scan the QR code with WhatsApp (Linked devices)`);
      qrLogged = true;
    } catch (error) {
      log(`ERROR: WhatsApp pairing QR code failed: ${String(error)}`);
    }
  };
  const dropQr = (): void => {
    waiting = undefined;
    removePairingQr(qrFile);
  };
  const end = await new Promise<ConnectionEnd>((resolve) => {
    let openedAt: number | undefined;
    const finish = (statusCode?: number) => {
      signal.removeEventListener("abort", onAbort);
      dropQr();
      closeSocket(socket);
      const openedFor = openedAt === undefined ? 0 : Date.now() - openedAt;
      resolve({ stable: openedFor >= STABLE_CONNECTION_MS, statusCode });
    };
    const onAbort = () => finish();
    socket.ev.on("creds.update", credentials.save);
    socket.ev.on("connection.update", (update) => {
      const status = update as ConnectionUpdate;
      if (typeof status.qr === "string") void showQr(status.qr);
      if (status.connection === "open") {
        if (openedAt === undefined) openedAt = Date.now();
        dropQr();
      }
      if (status.connection === "close") finish(status.lastDisconnect?.error?.output?.statusCode);
    });
    socket.ev.on("messages.upsert", (payload) => {
      const upsert = payload as { messages?: RawWhatsAppMessage[]; type?: unknown };
      if (upsert.type !== "notify") return;
      for (const raw of upsert.messages ?? []) {
        const message = whatsAppInbound(raw);
        if (message) void onMessage(message);
      }
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  // The next socket reads the credentials from disk, so the writes of this one finish first.
  await credentials.settled();
  return end;
}

/**
 * Keeps the Baileys session connected until the signal aborts or WhatsApp refuses it: a logout (401), a forbidden (403)
 * or a multidevice mismatch (411) is not retried. Every other close reconnects after a pause that doubles with each failed
 * connection, capped at one minute, and the pause starts again at one second only after a connection that stayed open for a
 * minute. A replacement (440) is a close like any other: a send on the same session causes it, so the listener never stops
 * for it. A second replacement in a row on a connection that did not stay open for a minute logs one WARN that another
 * client may use the session.
 * Baileys closes the socket after a scan and expects a new one at once, so a restart request (515) has no pause when it is
 * the first of such closes in a row or follows a connection that stayed open for a minute.
 */
export async function runWhatsAppInbound(options: {
  settings: WhatsAppSettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  loadModule?: () => Promise<BaileysModule>;
  renderQr?: (data: string) => Promise<string>;
}): Promise<void> {
  const { settings, onMessage, signal, log } = options;
  const baileys = await (options.loadModule ?? loadBaileys)();
  mkdirSync(settings.authDir, { recursive: true, mode: 0o700 });
  // Synchronous on abort: the daemon exits right after an abort, so the finally below may not run.
  signal.addEventListener("abort", () => removePairingQr(join(settings.authDir, QR_FILE)), { once: true });
  let failures = 0;
  let previousRestart = false;
  let previousReplaced = false;
  let warnedOtherClient = false;
  try {
    while (!signal.aborted) {
      const end = await connectOnce(baileys, settings, onMessage, signal, log, options.renderQr ?? renderQrText);
      if (end.stable) failures = 0;
      if (signal.aborted) return;
      if (end.statusCode === baileys.DisconnectReason.loggedOut) {
        log("ERROR: WhatsApp session was logged out; not reconnecting. Delete the session files in OMC_WHATSAPP_AUTH_DIR and restart the reply listener to pair again");
        return;
      }
      const { forbidden, multideviceMismatch } = baileys.DisconnectReason;
      if (end.statusCode === forbidden || end.statusCode === multideviceMismatch) {
        log(`ERROR: WhatsApp closed the connection (status ${end.statusCode}); not reconnecting. Restart the reply listener to try again`);
        return;
      }
      const replaced = end.statusCode === baileys.DisconnectReason.connectionReplaced;
      if (replaced && previousReplaced && !end.stable && !warnedOtherClient) {
        warnedOtherClient = true;
        log(`WARN: WhatsApp replaced the connection again right after a reconnect (status ${end.statusCode}); another client may use this session. The listener keeps reconnecting; stop any other client to get replies`);
      }
      previousReplaced = replaced && !end.stable;
      const restart = end.statusCode === baileys.DisconnectReason.restartRequired;
      const immediate = restart && (end.stable || !previousRestart);
      previousRestart = restart;
      if (immediate) continue;
      const delay = whatsAppReconnectDelay(failures++);
      log(`WARN: WhatsApp connection closed (status ${end.statusCode ?? "unknown"}); reconnecting in ${delay / 1000} s`);
      await pause(delay, signal);
    }
  } finally {
    removePairingQr(join(settings.authDir, QR_FILE));
  }
}

/** Resolves when the socket reports an open connection; a send before that is refused by Baileys. */
function whenOpen(socket: BaileysSocket, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WhatsApp connection did not open in time")), timeoutMs);
    socket.ev.on("connection.update", (update) => {
      const status = update as { connection?: unknown; lastDisconnect?: { error?: unknown } };
      if (status.connection === "open") {
        clearTimeout(timer);
        resolve();
      } else if (status.connection === "close") {
        clearTimeout(timer);
        reject(new Error("WhatsApp connection closed before it opened"));
      }
    });
  });
}

/** The text in parts of at most WHATSAPP_MAX_TEXT_CHARS characters, never inside a code point. */
export function splitForWhatsApp(text: string): string[] {
  const characters = Array.from(text.trim());
  const parts: string[] = [];
  for (let i = 0; i < characters.length; i += WHATSAPP_MAX_TEXT_CHARS) {
    parts.push(characters.slice(i, i + WHATSAPP_MAX_TEXT_CHARS).join(""));
  }
  return parts;
}

/** Sends the notification to the home chat. */
export async function sendWhatsApp(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  loadModule: () => Promise<BaileysModule> = loadBaileys,
): Promise<NotificationResult> {
  const settings = whatsAppSettings(env);
  if (!settings.homeChannel) {
    return { platform: "whatsapp", success: false, error: "OMC_WHATSAPP_HOME_CHANNEL must be set" };
  }
  let socket: BaileysSocket | undefined;
  try {
    const baileys = await loadModule();
    const { state, saveCreds } = await baileys.useMultiFileAuthState(settings.authDir);
    // The message may still go out when a write fails, so the failure does not change the result: a resend would repeat it.
    const credentials = credentialWriter(saveCreds, (error) => console.warn(`[notifications] WhatsApp credentials were not saved: ${String(error)}`));
    socket = baileys.makeWASocket({ auth: state });
    socket.ev.on("creds.update", credentials.save);
    await whenOpen(socket, OPEN_TIMEOUT_MS);
    for (const part of splitForWhatsApp(payload.message)) {
      await socket.sendMessage(settings.homeChannel, { text: part });
    }
    await credentials.settled();
    return { platform: "whatsapp", success: true };
  } catch (error) {
    return { platform: "whatsapp", success: false, error: `WhatsApp send failed: ${String(error)}` };
  } finally {
    socket?.end();
  }
}

export const whatsAppAdapter: PlatformAdapter = {
  id: "whatsapp",
  async send(payload) {
    if (!whatsAppBanRiskAccepted()) return { platform: "whatsapp", success: false, error: WHATSAPP_NOT_ACCEPTED };
    return sendWhatsApp(payload);
  },
  async startInbound(onMessage, signal, log) {
    if (!whatsAppBanRiskAccepted()) {
      log(`ERROR: WhatsApp listener not started: ${WHATSAPP_NOT_ACCEPTED}`);
      return;
    }
    await runWhatsAppInbound({ settings: whatsAppSettings(), onMessage, signal, log });
  },
};
