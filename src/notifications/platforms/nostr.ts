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
import { pairRefusedSender } from "./webhook-channel.js";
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
const SUBSCRIPTION_ID = "omc-dm";
const RETRY_MS = 5000;
/** A resumed subscription asks for events from this long before its relay's last data, so a message sent during a break is not missed. */
const RESUME_OVERLAP_S = 60;
/** A subscription that hears nothing for this long is pinged, then dropped if it stays silent: a slept laptop or an expired NAT entry leaves a socket that never reports close. */
export const NOSTR_IDLE_TIMEOUT_MS = 60_000;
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

/** True for the relay's end-of-stored-events mark of our subscription: the events before it are history replayed on connect. */
function endOfStoredEvents(frame: string): boolean {
  try {
    const parts = JSON.parse(frame) as unknown;
    return Array.isArray(parts) && parts[0] === "EOSE" && parts[1] === SUBSCRIPTION_ID;
  } catch {
    return false;
  }
}

export interface NostrInboundOptions {
  settings: NostrSettings & { secretKey: Buffer; relays: string[] };
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  senderAllowed: (senderId: string) => boolean;
  /** Called with the sender id of each live message the gate refuses: the pairing hook. */
  refused?: (senderId: string) => void;
  connect?: WsOptions["connect"];
}

/** Holds one subscription per relay until the signal aborts; a closed relay connection is reopened after RETRY_MS. */
export async function runNostrInbound(options: NostrInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log, senderAllowed, refused } = options;
  const ownPublicKey = schnorrPublicKey(settings.secretKey).toString("hex");
  const seen = new Set<string>();
  // Per relay, the time (Unix seconds) a reconnect resumes from: the last data it sent once its connection reached the EOSE.
  const lastDataAt = new Map<string, number>();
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
        // Set by this connection's end-of-stored-events mark. Before it, a message is history replayed on connect and never starts pairing.
        let live = false;
        openWebSocket({
          url: relay,
          connect: options.connect,
          signal,
          idleTimeoutMs: NOSTR_IDLE_TIMEOUT_MS,
          onOpen: (client) => {
            const now = Math.floor(Date.now() / 1000);
            const resumeAt = Math.min(now, lastDataAt.get(relay) ?? now);
            // Kept until this connection's EOSE moves it, so a drop during the replay resumes from the same point.
            lastDataAt.set(relay, resumeAt);
            const since = resumeAt - RESUME_OVERLAP_S;
            client.send(JSON.stringify(["REQ", SUBSCRIPTION_ID, { kinds: [DIRECT_MESSAGE_KIND], "#p": [ownPublicKey], since }]));
          },
          onMessage: (frame) => {
            const inbound = parseInbound(frame);
            if (!inbound && endOfStoredEvents(frame)) live = true;
            // Only data after this connection's EOSE moves lastDataAt: the history replayed before it is sent again on resume.
            if (live) lastDataAt.set(relay, Math.floor(Date.now() / 1000));
            if (!inbound) return;
            const { event, message } = inbound;
            if (seen.has(event.id)) return;
            seen.add(event.id);
            if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value as string);
            if (!senderAllowed(message.senderId)) {
              // The bot's own message never starts pairing for itself.
              if (live && event.pubkey !== ownPublicKey) refused?.(message.senderId);
              return;
            }
            void onMessage(message);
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
        const wake = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, RETRY_MS);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  };
  await Promise.all(settings.relays.map((relay) => serve(relay)));
}

/** How one relay ended a publish: it answered OK, it refused the event, it took the event and never answered, or it was never reached. */
type PublishOutcome = "accepted" | "refused" | "unconfirmed" | "unreached";

/**
 * Publishes one encrypted direct message to every relay; succeeds when a relay answers OK for it. A relay that took the
 * event and never answered leaves the send uncertain: the result says the message may still have been delivered.
 */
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
  const publish = async (relay: string): Promise<PublishOutcome> => {
    // Closes the connection in any state, also one that is still in its handshake when the time is up.
    const connection = new AbortController();
    // Set once the event is handed to the socket: from then on a missing OK means the relay may already hold it.
    let written = false;
    let settled = false;
    try {
      return await new Promise<PublishOutcome>((resolve) => {
        const settle = (outcome: PublishOutcome): void => {
          settled = true;
          clearTimeout(timer);
          resolve(outcome);
        };
        const unanswered = (): PublishOutcome => (written ? "unconfirmed" : "unreached");
        const timer = setTimeout(() => settle(unanswered()), PUBLISH_TIMEOUT_MS);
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
            if (parts[0] === "OK" && parts[1] === event.id) settle(parts[2] === true ? "accepted" : "refused");
          },
          onClose: () => settle(unanswered()),
        }).then(
          (opened) => {
            // A publish that already gave up during the handshake sends nothing.
            if (settled) return;
            written = true;
            opened.send(JSON.stringify(["EVENT", event]));
          },
          () => settle("unreached"),
        );
      });
    } finally {
      connection.abort();
    }
  };
  const outcomes = await Promise.all(
    settings.relays.map((relay) => publish(relay).catch((): PublishOutcome => "unreached")),
  );
  if (outcomes.includes("accepted")) return { platform: "nostr", success: true };
  // The result is uncertain, not failed: a repeat of the send could post the same message twice.
  if (outcomes.includes("unconfirmed")) {
    return {
      platform: "nostr",
      success: false,
      error: "no relay confirmed the message; it may still have been delivered",
      retry: { delivered: "unknown" },
    };
  }
  return { platform: "nostr", success: false, error: "no relay accepted the message" };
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
      refused: pairRefusedSender(nostrAdapter, log),
    });
  },
};
