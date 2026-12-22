/**
 * Zalo personal-account adapter over zca-js, an unofficial client for the personal Zalo API. It is optional: the package
 * is an optionalDependency and is loaded only when OMC_ZALO_PERSONAL=1. The session credentials are kept under
 * OMC_ZALO_PERSONAL_AUTH_DIR (default: the OMC state directory); the first run pairs with a QR code, written to qr.png
 * in that directory (owner-only) and logged by path. Inbound: user and group messages with text from allowed senders. Outbound: text to OMC_ZALO_PERSONAL_HOME_CHANNEL
 * (a thread id), with the thread type set by OMC_ZALO_PERSONAL_HOME_TYPE ("user" or "group", default "user").
 * zca-js is not an official Zalo API; the account can be restricted for automation, and this is stated in the setup notes.
 */

import { mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";

export interface ZaloPersonalSettings {
  authDir: string;
  homeChannel?: string;
  homeType: "user" | "group";
}

export function zaloPersonalSettings(env: NodeJS.ProcessEnv = process.env): ZaloPersonalSettings {
  const type = env.OMC_ZALO_PERSONAL_HOME_TYPE?.trim().toLowerCase();
  return {
    authDir: env.OMC_ZALO_PERSONAL_AUTH_DIR?.trim() || getGlobalOmcStatePath("notify", "zalo-personal"),
    homeChannel: env.OMC_ZALO_PERSONAL_HOME_CHANNEL?.trim() || undefined,
    homeType: type === "group" ? "group" : "user",
  };
}

/** The zca-js surface the adapter uses. Typed here so this module needs no compile-time import of the package. */
export interface ZcaModule {
  Zalo: new (options?: Record<string, unknown>) => {
    loginQR(options?: Record<string, unknown>, callback?: (event: LoginEvent) => unknown): Promise<ZcaApi>;
    login(credentials: StoredCredentials): Promise<ZcaApi>;
  };
  ThreadType: { User: number; Group: number };
}

/**
 * The zca-js login-QR events the adapter uses: the code to scan (QRCodeGenerated, 0; data.image is the PNG as base64,
 * without its data-URL prefix), an expired code (QRCodeExpired, 1; actions.retry asks for a new one) and the session
 * credentials (GotLoginInfo, 4).
 */
export interface LoginEvent {
  type: number;
  data?: { image: string } | StoredCredentials | null;
  actions?: { retry: () => unknown };
}

/** What zca-js needs to log in again without a QR scan: the device id, the cookie jar and the user agent. */
export interface StoredCredentials {
  imei: string;
  cookie: unknown;
  userAgent: string;
}

const QR_GENERATED = 0;
const QR_EXPIRED = 1;
const QR_GOT_LOGIN_INFO = 4;

export interface ZcaApi {
  listener: {
    on(event: "message", handler: (message: unknown) => void): void;
    on(event: "error", handler: (error: unknown) => void): void;
    start(options?: { retryOnClose?: boolean }): void;
    stop(): void;
  };
  sendMessage(message: string, threadId: string, type?: number): Promise<unknown>;
}

interface RawZaloMessage {
  type?: unknown;
  isSelf?: unknown;
  threadId?: unknown;
  data?: { msgId?: unknown; content?: unknown; dName?: unknown; uidFrom?: unknown };
}

/** The inbound message of one zca-js message event, or null for own messages and non-text content. */
export function zaloPersonalInbound(raw: RawZaloMessage): InboundMessage | null {
  if (raw.isSelf === true) return null;
  const threadId = typeof raw.threadId === "string" ? raw.threadId : "";
  const messageId = typeof raw.data?.msgId === "string" ? raw.data.msgId : "";
  const content = raw.data?.content;
  const text = typeof content === "string" ? content.trim() : "";
  const sender = typeof raw.data?.uidFrom === "string" ? raw.data.uidFrom : "";
  if (threadId === "" || messageId === "" || text === "" || sender === "") return null;
  const name = typeof raw.data?.dName === "string" && raw.data.dName !== "" ? raw.data.dName : sender;
  return { platform: "zalo-personal", chat: threadId, senderId: sender, sender: name, messageId, text };
}

// The specifier is a variable so the compiler does not need the optional package's types; the shape is ZcaModule.
const ZCA_PACKAGE = "zca-js";

async function loadZca(): Promise<ZcaModule> {
  try {
    return (await import(ZCA_PACKAGE)) as ZcaModule;
  } catch (error) {
    throw new Error(`the zca-js package is not installed (optionalDependency): ${String(error)}`);
  }
}

/** The stored login credentials: a file under the auth directory, written with owner-only permissions. */
function credentialsFile(settings: ZaloPersonalSettings): string {
  return join(settings.authDir, "credentials.json");
}

/** The pairing QR code: written while a pairing waits for the scan, removed when the pairing ends. */
function qrCodeFile(settings: ZaloPersonalSettings): string {
  return join(settings.authDir, "qr.png");
}

/** Pairs by QR code once and stores the credentials that the login event reports. */
async function pair(settings: ZaloPersonalSettings, zca: ZcaModule, log: (message: string) => void): Promise<ZcaApi> {
  const zalo = new zca.Zalo({});
  const qrFile = qrCodeFile(settings);
  let credentials: StoredCredentials | undefined;
  const api = await zalo.loginQR({}, (event: LoginEvent) => {
    if (event.type === QR_GENERATED && event.data && "image" in event.data) {
      mkdirSync(settings.authDir, { recursive: true, mode: 0o700 });
      writeFileSync(qrFile, Buffer.from(event.data.image, "base64"), { mode: 0o600 });
      log(`Zalo personal: scan the QR code in ${qrFile} with the Zalo app to pair this session`);
    }
    if (event.type === QR_EXPIRED) {
      log("Zalo personal: the QR code expired; requesting a new one");
      event.actions?.retry();
    }
    if (event.type === QR_GOT_LOGIN_INFO && event.data && !("image" in event.data)) credentials = event.data;
  }).finally(() => rmSync(qrFile, { force: true }));
  if (!credentials) throw new Error("Zalo login did not report credentials");
  const file = credentialsFile(settings);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(credentials), { mode: 0o600 });
  return api;
}

/** Logs in from the stored credentials, without a QR scan. */
async function loginWithStored(settings: ZaloPersonalSettings, zca: ZcaModule): Promise<ZcaApi> {
  const stored = JSON.parse(readFileSync(credentialsFile(settings), "utf-8")) as StoredCredentials;
  return new zca.Zalo({}).login(stored);
}

export async function runZaloPersonalInbound(options: {
  settings: ZaloPersonalSettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  senderAllowed: (senderId: string) => boolean;
  loadModule?: () => Promise<ZcaModule>;
}): Promise<void> {
  const { settings, onMessage, signal, log, senderAllowed } = options;
  const zca = await (options.loadModule ?? loadZca)();
  // A session without stored credentials is paired first: the QR code is requested and the scan is logged.
  const api = existsSync(credentialsFile(settings))
    ? await loginWithStored(settings, zca)
    : await pair(settings, zca, log);
  // An 'error' event with no listener is thrown by the emitter and would end the daemon; the error is logged instead.
  api.listener.on("error", (error) => log(`WARN: Zalo personal listener error: ${String(error)}`));
  api.listener.on("message", (payload) => {
    const message = zaloPersonalInbound(payload as RawZaloMessage);
    if (message && senderAllowed(message.senderId)) void onMessage(message);
  });
  api.listener.start({ retryOnClose: true });
  signal.addEventListener("abort", () => api.listener.stop(), { once: true });
  await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

/** Sends the notification to the home thread through a logged-in session. */
export async function sendZaloPersonal(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  loadModule: () => Promise<ZcaModule> = loadZca,
): Promise<NotificationResult> {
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
  } catch (error) {
    return { platform: "zalo-personal", success: false, error: `Zalo personal send failed: ${String(error)}` };
  }
}

export const zaloPersonalAdapter: PlatformAdapter = {
  id: "zalo-personal",
  send: (payload) => sendZaloPersonal(payload),
  async startInbound(onMessage, signal, log) {
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await runZaloPersonalInbound({
      settings: zaloPersonalSettings(),
      onMessage,
      signal,
      log,
      senderAllowed: (senderId) => senderAllowed("zalo-personal", senderId),
    });
  },
};
