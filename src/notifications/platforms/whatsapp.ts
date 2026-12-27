/**
 * WhatsApp adapter over Baileys, an unofficial multi-device client. It is optional: the package is an optionalDependency
 * and is loaded only when OMC_WHATSAPP=1. The session is stored under OMC_WHATSAPP_AUTH_DIR (default: the OMC state
 * directory); the first run writes a QR code for pairing to pairing-qr.txt there and logs its path. Inbound: messages
 * from allowed numbers that contain text. Outbound: text to OMC_WHATSAPP_HOME_CHANNEL (a JID such as 15551234567@s.whatsapp.net or a group JID).
 * Baileys is not an official WhatsApp API; the account can be restricted for automation, and this is stated in the
 * setup notes of the channel.
 */

import { join } from "node:path";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { removePairingQr, writePairingQr } from "./pairing-qr.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";

const OPEN_TIMEOUT_MS = 30_000;
const RECONNECT_DELAY_MS = 5_000;
const RECONNECT_DELAY_MAX_MS = 5 * 60_000;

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
  DisconnectReason: { loggedOut: number; restartRequired: number };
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

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
}

/**
 * Keeps a Baileys session open and routes its messages to onMessage. Baileys does not reconnect a closed socket, and it
 * closes the socket after a pairing too, so every closure except a logout opens a new one. Returns on the signal or a logout.
 */
export async function runWhatsAppInbound(options: {
  settings: WhatsAppSettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  senderAllowed: (senderId: string) => boolean;
  loadModule?: () => Promise<BaileysModule>;
  renderQr?: (data: string) => Promise<string>;
  reconnectDelayMs?: number;
}): Promise<void> {
  const { settings, onMessage, signal, log, senderAllowed } = options;
  const renderQr = options.renderQr ?? renderQrText;
  const firstDelay = options.reconnectDelayMs ?? RECONNECT_DELAY_MS;
  const qrFile = join(settings.authDir, "pairing-qr.txt");
  const baileys = await (options.loadModule ?? loadBaileys)();
  let delay = firstDelay;
  while (!signal.aborted) {
    const { state, saveCreds } = await baileys.useMultiFileAuthState(settings.authDir);
    if (signal.aborted) return;
    const credentials = credentialWriter(saveCreds, (error) => log(`ERROR: WhatsApp credentials were not saved: ${String(error)}`));
    // The QR steps run in order, so a code that is still being drawn cannot be written after the pairing removed it.
    let qrSteps = Promise.resolve();
    const qrStep = (step: () => Promise<void> | void): void => {
      qrSteps = qrSteps.then(step).catch((error) => log(`ERROR: WhatsApp pairing QR code failed: ${String(error)}`));
    };
    let qrLogged = false;
    const socket = baileys.makeWASocket({ auth: state });
    const closeCode = await new Promise<number | undefined>((resolve) => {
      const stop = (): void => {
        socket.end();
        resolve(undefined);
      };
      signal.addEventListener("abort", stop, { once: true });
      socket.ev.on("creds.update", credentials.save);
      socket.ev.on("connection.update", (update) => {
        const status = update as {
          connection?: unknown;
          qr?: unknown;
          lastDisconnect?: { error?: { output?: { statusCode?: number } } };
        };
        const { qr } = status;
        if (typeof qr === "string") {
          qrStep(async () => {
            writePairingQr(qrFile, await renderQr(qr));
            if (!qrLogged) log(`WhatsApp is not paired: print ${qrFile} in a terminal and scan the QR code with WhatsApp (Linked devices)`);
            qrLogged = true;
          });
        }
        if (status.connection === "open") {
          delay = firstDelay;
          qrStep(() => removePairingQr(qrFile));
        }
        if (status.connection === "close") {
          signal.removeEventListener("abort", stop);
          resolve(status.lastDisconnect?.error?.output?.statusCode);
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
    });
    // The next socket reads the credentials from disk, so the writes of this one finish first. Its code is no longer valid.
    qrStep(() => removePairingQr(qrFile));
    await Promise.all([credentials.settled(), qrSteps]);
    if (signal.aborted) return;
    if (closeCode === baileys.DisconnectReason.loggedOut) {
      log(`ERROR: WhatsApp session was logged out; remove ${settings.authDir} and restart the reply listener to pair again`);
      return;
    }
    if (closeCode === baileys.DisconnectReason.restartRequired) continue;
    log(`WARN: WhatsApp connection closed (${closeCode ?? "no status"}); reconnecting in ${delay} ms`);
    await abortableDelay(delay, signal);
    delay = Math.min(delay * 2, RECONNECT_DELAY_MAX_MS);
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
    await socket.sendMessage(settings.homeChannel, { text: payload.message });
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
  send: (payload) => sendWhatsApp(payload),
  async startInbound(onMessage, signal, log) {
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
