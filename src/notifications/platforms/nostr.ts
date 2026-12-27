/**
 * Nostr adapter for direct messages (NIP-04, kind 4). Inbound: a subscription to the kind-4 events tagged with the bot's
 * public key on each relay in OMC_NOSTR_RELAYS (comma-separated ws:// or wss:// URLs). An event is handled only when its id
 * and signature check out, the sender's key is allowed, and it decrypts. Outbound: an encrypted event to the recipient
 * OMC_NOSTR_HOME_CHANNEL (x-only public key, hex), signed and published to every relay; the send succeeds when one relay
 * answers OK. Settings: OMC_NOSTR_PRIVATE_KEY (32-byte hex secret key), OMC_NOSTR_RELAYS, OMC_NOSTR_HOME_CHANNEL.
 */

import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { openWebSocket, type WsOptions } from "./ws-client.js";
import {
  nip04Decrypt,
  nip04Encrypt,
  schnorrPublicKey,
  signNostrEvent,
  verifyNostrEvent,
  type NostrEvent,
} from "./nostr-crypto.js";

const DIRECT_MESSAGE_KIND = 4;
const RETRY_MS = 5000;
const PUBLISH_TIMEOUT_MS = 10_000;
/** Ids of recent events, so a relay that sends one twice is handled once. */
const SEEN_LIMIT = 5000;
const HEX_KEY = /^[0-9a-f]{64}$/;

export interface NostrSettings {
  secretKey?: Buffer;
  relays: string[];
  homeChannel?: string;
}

export function nostrSettings(env: NodeJS.ProcessEnv = process.env): NostrSettings {
  const key = env.OMC_NOSTR_PRIVATE_KEY?.trim().toLowerCase() ?? "";
  const home = env.OMC_NOSTR_HOME_CHANNEL?.trim().toLowerCase() ?? "";
  return {
    secretKey: HEX_KEY.test(key) ? Buffer.from(key, "hex") : undefined,
    relays: (env.OMC_NOSTR_RELAYS ?? "")
      .split(",")
      .map((relay) => relay.trim())
      .filter((relay) => relay !== ""),
    homeChannel: HEX_KEY.test(home) ? home : undefined,
  };
}

/** The inbound message of one relay frame, or null when the frame is not a valid direct message to this key. */
export function nostrInbound(frame: string, ownPublicKey: string, secretKey: Buffer): { event: NostrEvent; message: InboundMessage } | null {
  const parts = JSON.parse(frame) as unknown;
  if (!Array.isArray(parts) || parts[0] !== "EVENT" || typeof parts[2] !== "object" || parts[2] === null) return null;
  const event = parts[2] as NostrEvent;
  if (event.kind !== DIRECT_MESSAGE_KIND || typeof event.pubkey !== "string" || typeof event.id !== "string") return null;
  const addressed = event.tags.some((tag) => tag[0] === "p" && tag[1] === ownPublicKey);
  if (!addressed || !verifyNostrEvent(event)) return null;
  const text = nip04Decrypt(event.content, secretKey, event.pubkey).trim();
  if (text === "") return null;
  return {
    event,
    message: {
      platform: "nostr",
      chat: event.pubkey,
      senderId: event.pubkey,
      sender: event.pubkey.slice(0, 12),
      messageId: event.id,
      text,
    },
  };
}

export interface NostrInboundOptions {
  settings: NostrSettings & { secretKey: Buffer; relays: string[] };
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  senderAllowed: (senderId: string) => boolean;
  connect?: WsOptions["connect"];
}

/** Holds one subscription per relay until the signal aborts; a closed relay connection is reopened after RETRY_MS. */
export async function runNostrInbound(options: NostrInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log, senderAllowed } = options;
  const ownPublicKey = schnorrPublicKey(settings.secretKey).toString("hex");
  const seen = new Set<string>();
  // A frame that is not JSON, or not a direct message to this key, is dropped without an error.
  const parseInbound = (frame: string): ReturnType<typeof nostrInbound> => {
    try {
      return nostrInbound(frame, ownPublicKey, settings.secretKey);
    } catch {
      return null;
    }
  };
  const serve = async (relay: string): Promise<void> => {
    while (!signal.aborted) {
      await new Promise<void>((resolve) => {
        openWebSocket({
          url: relay,
          connect: options.connect,
          signal,
          onOpen: (client) => {
            client.send(JSON.stringify(["REQ", "omc-dm", { kinds: [DIRECT_MESSAGE_KIND], "#p": [ownPublicKey], since: Math.floor(Date.now() / 1000) - 60 }]));
          },
          onMessage: (frame) => {
            const inbound = parseInbound(frame);
            if (!inbound || seen.has(inbound.event.id)) return;
            if (!senderAllowed(inbound.message.senderId)) return;
            seen.add(inbound.event.id);
            if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value as string);
            void onMessage(inbound.message);
          },
          onClose: resolve,
        }).then(
          () => undefined,
          (error: unknown) => {
            log(`WARN: Nostr relay ${relay} failed: ${String(error)}`);
            resolve();
          },
        );
      });
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, RETRY_MS);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
  };
  await Promise.all(settings.relays.map((relay) => serve(relay)));
}

/** Publishes one encrypted direct message to every relay; succeeds when a relay answers OK for it. */
export async function sendNostr(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  connect?: WsOptions["connect"],
): Promise<NotificationResult> {
  const settings = nostrSettings(env);
  if (!settings.secretKey || !settings.homeChannel || settings.relays.length === 0) {
    return {
      platform: "nostr",
      success: false,
      error: "OMC_NOSTR_PRIVATE_KEY, OMC_NOSTR_HOME_CHANNEL and OMC_NOSTR_RELAYS must be set",
    };
  }
  const event = signNostrEvent(
    {
      created_at: Math.floor(Date.now() / 1000),
      kind: DIRECT_MESSAGE_KIND,
      tags: [["p", settings.homeChannel]],
      content: nip04Encrypt(payload.message, settings.secretKey, settings.homeChannel),
    },
    settings.secretKey,
  );
  const publish = async (relay: string): Promise<boolean> => {
    // Closes the connection in any state, also one that is still in its handshake when the time is up.
    const connection = new AbortController();
    try {
      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), PUBLISH_TIMEOUT_MS);
        openWebSocket({
          url: relay,
          connect,
          signal: connection.signal,
          onMessage: (frame) => {
            let parts: unknown[];
            try {
              parts = JSON.parse(frame) as unknown[];
            } catch {
              return;
            }
            if (parts[0] === "OK" && parts[1] === event.id) {
              clearTimeout(timer);
              resolve(parts[2] === true);
            }
          },
          onClose: () => {
            clearTimeout(timer);
            resolve(false);
          },
        }).then(
          (opened) => {
            opened.send(JSON.stringify(["EVENT", event]));
          },
          () => {
            clearTimeout(timer);
            resolve(false);
          },
        );
      });
    } finally {
      connection.abort();
    }
  };
  const results = await Promise.all(settings.relays.map((relay) => publish(relay).catch(() => false)));
  if (!results.some(Boolean)) {
    return { platform: "nostr", success: false, error: "no relay accepted the message" };
  }
  return { platform: "nostr", success: true };
}

export const nostrAdapter: PlatformAdapter = {
  id: "nostr",
  send: (payload) => sendNostr(payload),
  async startInbound(onMessage, signal, log) {
    const settings = nostrSettings();
    if (!settings.secretKey || settings.relays.length === 0) {
      log("ERROR: Nostr listener not started: OMC_NOSTR_PRIVATE_KEY and OMC_NOSTR_RELAYS are required");
      return;
    }
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await runNostrInbound({
      settings: { ...settings, secretKey: settings.secretKey, relays: settings.relays },
      onMessage,
      signal,
      log,
      senderAllowed: (senderId) => senderAllowed("nostr", senderId),
    });
  },
};
