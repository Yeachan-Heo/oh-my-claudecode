/**
 * Delivery claims: a record on disk before an outbound effect, so that a restart cannot send the same segment twice.
 *
 * Each key moves through claimed -> sending -> sent. A claim with no send started is replayed once after a restart.
 * A send that was started but never confirmed becomes unknown, and an unknown key is never sent again: the process
 * may have stopped after the effect, and a second send would duplicate it.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";

export type ClaimStatus = "claimed" | "sending" | "sent" | "unknown";

export interface ClaimStore {
  /** The claims file: `<state>/channels/<adapter>/<account>/claims.json` */
  readonly path: string;
}

export type DeliveryResult =
  | { outcome: "sent" }
  | { outcome: "already-sent" }
  | { outcome: "unknown"; error?: string };

const CLAIM_STATUSES: readonly ClaimStatus[] = ["claimed", "sending", "sent", "unknown"];
const SEGMENT = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_KEY_LENGTH = 512;

/** Opens the claims of one adapter account. Creates nothing until a claim is written. */
export function openClaimStore(stateRoot: string, adapter: string, account: string): ClaimStore {
  for (const [name, value] of [["adapter", adapter], ["account", account]] as const) {
    if (!SEGMENT.test(value)) throw new Error(`delivery claims: ${name} must be a plain name, got ${JSON.stringify(value)}`);
  }
  return { path: join(stateRoot, "channels", adapter, account, "claims.json") };
}

/** Current status of a key, or undefined when no claim was written for it. */
export function claimStatus(store: ClaimStore, key: string): ClaimStatus | undefined {
  return readClaims(store)[key];
}

/** Writes the claim for a key before any effect. Keeps an existing claim as it is. */
export function claimDelivery(store: ClaimStore, key: string): void {
  checkKey(key);
  const claims = readClaims(store);
  if (claims[key] !== undefined) return;
  claims[key] = "claimed";
  writeClaims(store, claims);
}

/** Records that the effect is about to run. Must be written before the effect, and only from `claimed`. */
export function markSending(store: ClaimStore, key: string): void {
  setStatus(store, key, "claimed", "sending");
}

/** Records that the effect was confirmed. Only from `sending`. */
export function markSent(store: ClaimStore, key: string): void {
  setStatus(store, key, "sending", "sent");
}

/**
 * Sends a key at most once. The effect runs only from a claim with no send started. A key whose send was started
 * but not confirmed, or whose effect threw, is marked unknown and is not sent again.
 */
export function deliver(store: ClaimStore, key: string, effect: () => void): DeliveryResult {
  const early = startDelivery(store, key);
  if (early) return early;
  try {
    effect();
  } catch (error) {
    setStatus(store, key, "sending", "unknown");
    return { outcome: "unknown", error: error instanceof Error ? error.message : String(error) };
  }
  markSent(store, key);
  return { outcome: "sent" };
}

/** `deliver` for an effect that returns a promise, such as a network send. Same states and same guarantees. */
export async function deliverAsync(store: ClaimStore, key: string, effect: () => Promise<void>): Promise<DeliveryResult> {
  const early = startDelivery(store, key);
  if (early) return early;
  try {
    await effect();
  } catch (error) {
    setStatus(store, key, "sending", "unknown");
    return { outcome: "unknown", error: error instanceof Error ? error.message : String(error) };
  }
  markSent(store, key);
  return { outcome: "sent" };
}

/**
 * The first step of a delivery. Returns the outcome when the effect must not run: the key was sent, or its send was
 * started and not confirmed (marked unknown). Otherwise the key is claimed and marked sending, and the caller runs it.
 */
function startDelivery(store: ClaimStore, key: string): DeliveryResult | undefined {
  checkKey(key);
  const status = claimStatus(store, key);
  if (status === "sent") return { outcome: "already-sent" };
  if (status === "unknown") return { outcome: "unknown" };
  if (status === "sending") {
    setStatus(store, key, "sending", "unknown");
    return { outcome: "unknown" };
  }
  claimDelivery(store, key);
  markSending(store, key);
  return undefined;
}

function checkKey(key: string): void {
  if (key.length === 0 || key.length > MAX_KEY_LENGTH) {
    throw new Error(`delivery claims: key must be 1 to ${MAX_KEY_LENGTH} characters`);
  }
}

function setStatus(store: ClaimStore, key: string, from: ClaimStatus, to: ClaimStatus): void {
  checkKey(key);
  const claims = readClaims(store);
  if (claims[key] !== from) {
    throw new Error(`delivery claims: ${JSON.stringify(key)} is ${claims[key] ?? "missing"}, expected ${from}`);
  }
  claims[key] = to;
  writeClaims(store, claims);
}

/** A missing file is an empty store. A file that cannot be parsed is an error: nothing is sent on its basis. */
function readClaims(store: ClaimStore): Record<string, ClaimStatus> {
  if (!existsSync(store.path)) return {};
  const parsed: unknown = JSON.parse(readFileSync(store.path, "utf-8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`delivery claims: ${store.path} is not an object`);
  }
  // No prototype: a key such as "constructor" must read as missing, not as an inherited property.
  const claims: Record<string, ClaimStatus> = Object.create(null);
  for (const [key, status] of Object.entries(parsed)) {
    if (!CLAIM_STATUSES.includes(status as ClaimStatus)) {
      throw new Error(`delivery claims: ${store.path} has an unknown status for ${JSON.stringify(key)}`);
    }
    claims[key] = status as ClaimStatus;
  }
  return claims;
}

function writeClaims(store: ClaimStore, claims: Record<string, ClaimStatus>): void {
  const dir = dirname(store.path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  atomicWriteJsonSync(store.path, claims);
}
