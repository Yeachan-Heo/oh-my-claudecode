/**
 * Pairing of an unknown chat sender. The first message from a sender that is not allowed gets a pairing code; the
 * code is sent through the adapter's send to the owner. `omc notify pair approve <platform> <code>` adds the sender to
 * the platform's allow file (0600) and drops the code. A wrong code changes nothing.
 */

import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import type { NotificationResult } from "../types.js";
import { allowFilePath } from "./inbound.js";
import type { PlatformAdapter } from "./registry.js";
import { writeSecureJson } from "./secure-json.js";

export const PAIRING_CODE_LENGTH = 6;
/** A pending code is valid for one hour; an older one is refused and dropped. */
export const PENDING_TTL_MS = 60 * 60 * 1000;
/** Most pending codes kept per platform. While the list is full a new sender is refused; no code is evicted. */
export const PENDING_LIMIT = 100;
/** Upper-case letters and digits without the look-alikes 0, O, 1, I and L. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export interface PairingPaths {
  pendingFile: string;
  allowFile: string;
}

export function pairingPaths(platform: string): PairingPaths {
  return {
    pendingFile: getGlobalOmcStatePath("notify", `pending-${platform}.json`),
    allowFile: allowFilePath(platform),
  };
}

interface PendingEntry {
  senderId: string;
  createdAt: number;
}

interface PendingFile {
  codes: Record<string, PendingEntry>;
}

/** The pending codes still valid at `now`. An entry without a string sender or a creation time is dropped. */
function readPending(file: string, now: number): PendingFile {
  if (!existsSync(file)) return { codes: {} };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
    const codes = typeof parsed === "object" && parsed !== null ? (parsed as { codes?: unknown }).codes : undefined;
    if (typeof codes !== "object" || codes === null) return { codes: {} };
    const kept: Record<string, PendingEntry> = {};
    for (const [code, entry] of Object.entries(codes as Record<string, Partial<PendingEntry> | null>)) {
      if (typeof entry?.senderId !== "string" || typeof entry.createdAt !== "number") continue;
      if (now - entry.createdAt > PENDING_TTL_MS) continue;
      kept[code] = { senderId: entry.senderId, createdAt: entry.createdAt };
    }
    return { codes: kept };
  } catch {
    return { codes: {} };
  }
}

function randomCode(): string {
  let code = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/**
 * The pairing code of a sender. A sender that already has a pending code gets the same one back with created false.
 * A new sender while the list is full gets an empty code with created false, and no code is evicted.
 */
export function issuePairingCode(
  platform: string,
  senderId: string,
  paths: PairingPaths = pairingPaths(platform),
  now: number = Date.now(),
): { code: string; created: boolean } {
  const pending = readPending(paths.pendingFile, now);
  const existing = Object.entries(pending.codes).find(([, entry]) => entry.senderId === senderId);
  if (existing) return { code: existing[0], created: false };
  // Evicting an old code would drop one the owner may still approve, so a full list refuses the new sender.
  if (Object.keys(pending.codes).length >= PENDING_LIMIT) return { code: "", created: false };

  let code = randomCode();
  while (pending.codes[code] !== undefined) code = randomCode();
  pending.codes[code] = { senderId, createdAt: now };
  writeSecureJson(paths.pendingFile, pending);
  return { code, created: true };
}

export type ApprovalResult = { ok: true; senderId: string } | { ok: false; error: string };

/** The top-level object of the allow file: {} when the file does not exist, null when it cannot be read or parsed. */
function readAllowRecord(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Add the sender of a pending code to the allow file. An unknown code is refused and leaves every file unchanged. */
export function approvePairing(
  platform: string,
  code: string,
  paths: PairingPaths = pairingPaths(platform),
  now: number = Date.now(),
): ApprovalResult {
  const key = code.trim().toUpperCase();
  const pending = readPending(paths.pendingFile, now);
  const entry = pending.codes[key];
  if (entry === undefined) return { ok: false, error: `no pending pairing code ${key} for ${platform}` };

  // A missing file starts empty; a file that cannot be read or parsed is refused, not replaced, and its other keys are kept.
  const record = readAllowRecord(paths.allowFile);
  if (record === null || (record.senders !== undefined && !Array.isArray(record.senders))) {
    return { ok: false, error: `allow file ${paths.allowFile} cannot be read; fix or remove it, then pair again` };
  }
  const allowed = Array.isArray(record.senders)
    ? record.senders.filter((item): item is string => typeof item === "string")
    : [];
  if (!allowed.includes(entry.senderId)) allowed.push(entry.senderId);
  writeSecureJson(paths.allowFile, { ...record, senders: allowed });

  delete pending.codes[key];
  writeSecureJson(paths.pendingFile, pending);
  return { ok: true, senderId: entry.senderId };
}

/** Removes one pending code. Used when its send failed: the owner never saw the code. */
function dropPendingCode(paths: PairingPaths, code: string): void {
  const pending = readPending(paths.pendingFile, Date.now());
  if (pending.codes[code] === undefined) return;
  delete pending.codes[code];
  writeSecureJson(paths.pendingFile, pending);
}

/** Longest sender id the owner sees; the stored and matched id is never shortened. */
const SENDER_SHOWN_MAX = 64;

/**
 * The sender id as the owner reads it in a pairing message. The id is text from the platform, so characters outside
 * the id alphabet (line breaks, control characters, spaces) become '?' and a long id is cut.
 */
function displaySenderId(senderId: string): string {
  const shown = senderId.replace(/[^A-Za-z0-9._@:+-]/g, "?");
  return shown.length > SENDER_SHOWN_MAX ? `${shown.slice(0, SENDER_SHOWN_MAX)}...` : shown;
}

/**
 * Send the pairing code for a sender that is not allowed. Only the first request for a sender is sent; repeats
 * return null so an unknown sender cannot flood the owner. A send that fails or throws drops the code, so the
 * sender's next message gets a new one.
 */
export async function requestPairing(
  adapter: PlatformAdapter,
  senderId: string,
  paths: PairingPaths = pairingPaths(adapter.id),
): Promise<NotificationResult | null> {
  if (adapter.allowsPairing === false) return null;
  const { code, created } = issuePairingCode(adapter.id, senderId, paths);
  if (!created) return null;
  let result: NotificationResult;
  try {
    result = await adapter.send({
      event: "ask-user-question",
      sessionId: "pairing",
      message: `Pairing code for ${adapter.id} sender ${displaySenderId(senderId)}: ${code}. Approve with: omc notify pair approve ${adapter.id} ${code}`,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    dropPendingCode(paths, code);
    throw error;
  }
  if (!result.success) dropPendingCode(paths, code);
  return result;
}
