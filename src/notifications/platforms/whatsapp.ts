/**
 * WhatsApp adapter over Baileys, an unofficial multi-device client. It is optional: the package is an optionalDependency
 * and is loaded only when OMC_WHATSAPP=1. The session is stored under OMC_WHATSAPP_AUTH_DIR (default: the OMC state
 * directory); the first run prints a QR code to the terminal for pairing. Inbound: messages from allowed numbers that
 * contain text. Outbound: text to OMC_WHATSAPP_HOME_CHANNEL (a JID such as 15551234567@s.whatsapp.net or a group JID).
 * Baileys is not an official WhatsApp API; the account can be restricted for automation. The adapter neither connects
 * nor sends until the owner has accepted that risk with `omc setup whatsapp --accept-ban-risk` (whatsapp-consent.ts).
 */

import { join } from "node:path";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import { WHATSAPP_NOT_ACCEPTED, whatsAppBanRiskAccepted } from "../whatsapp-consent.js";

const OPEN_TIMEOUT_MS = 30_000;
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
  DisconnectReason: { loggedOut: number };
}

export interface BaileysSocket {
  ev: { on(event: string, listener: (payload: unknown) => void): void };
  sendMessage(jid: string, content: { text: string }): Promise<unknown>;
  end(reason?: unknown): void;
}

interface RawWhatsAppMessage {
  key?: { remoteJid?: unknown; fromMe?: unknown; id?: unknown; participant?: unknown };
  message?: { conversation?: unknown; extendedTextMessage?: { text?: unknown } };
  pushName?: unknown;
}

/** The inbound message of one Baileys message, or null for messages that are not text from another account. */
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
  if (jid === "" || id === "" || text.trim() === "") return null;
  const sender = typeof raw.key.participant === "string" && raw.key.participant !== "" ? raw.key.participant : jid;
  return {
    platform: "whatsapp",
    chat: jid,
    senderId: sender.replace(/:\d+@/, "@"),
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

/** Opens the Baileys session and routes its messages to onMessage. Returns when the session ends. */
export async function runWhatsAppInbound(options: {
  settings: WhatsAppSettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  senderAllowed: (senderId: string) => boolean;
  loadModule?: () => Promise<BaileysModule>;
}): Promise<void> {
  const { settings, onMessage, signal, log, senderAllowed } = options;
  const baileys = await (options.loadModule ?? loadBaileys)();
  const { state, saveCreds } = await baileys.useMultiFileAuthState(join(settings.authDir));
  const socket = baileys.makeWASocket({ auth: state, printQRInTerminal: true });
  socket.ev.on("creds.update", () => void saveCreds());
  socket.ev.on("connection.update", (update) => {
    const status = update as { connection?: unknown; lastDisconnect?: { error?: { output?: { statusCode?: number } } } };
    if (status.connection === "close" && status.lastDisconnect?.error?.output?.statusCode === baileys.DisconnectReason.loggedOut) {
      log("ERROR: WhatsApp session was logged out; pair again");
    }
  });
  socket.ev.on("messages.upsert", (payload) => {
    const upsert = payload as { messages?: RawWhatsAppMessage[]; type?: unknown };
    if (upsert.type !== "notify") return;
    for (const raw of upsert.messages ?? []) {
      const message = whatsAppInbound(raw);
      if (message && senderAllowed(message.senderId)) void onMessage(message);
    }
  });
  signal.addEventListener("abort", () => socket.end(), { once: true });
  await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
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
    const { state, saveCreds } = await baileys.useMultiFileAuthState(join(settings.authDir));
    socket = baileys.makeWASocket({ auth: state, printQRInTerminal: false });
    socket.ev.on("creds.update", () => void saveCreds());
    await whenOpen(socket, OPEN_TIMEOUT_MS);
    for (const part of splitForWhatsApp(payload.message)) {
      await socket.sendMessage(settings.homeChannel, { text: part });
    }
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
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await runWhatsAppInbound({
      settings: whatsAppSettings(),
      onMessage,
      signal,
      log,
      senderAllowed: (senderId) => senderAllowed("whatsapp", senderId),
    });
  },
};
