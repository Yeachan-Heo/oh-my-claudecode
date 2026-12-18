/**
 * Pairing of an unknown chat sender. The first message from a sender that is not allowed gets a pairing code; the
 * code is sent through the adapter's send to the owner. `omc notify pair approve <platform> <code>` adds the sender to
 * the platform's allow file (0600) and drops the code. A wrong code changes nothing.
 */

import { randomInt, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import type { NotificationResult } from "../types.js";
import { allowFilePath } from "./inbound.js";
import type { PlatformAdapter } from "./registry.js";

export const PAIRING_CODE_LENGTH = 6;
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
}

interface PendingFile {
  codes: Record<string, PendingEntry>;
}

function readPending(file: string): PendingFile {
  if (!existsSync(file)) return { codes: {} };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
    const codes = typeof parsed === "object" && parsed !== null ? (parsed as { codes?: unknown }).codes : undefined;
    return typeof codes === "object" && codes !== null ? { codes: codes as Record<string, PendingEntry> } : { codes: {} };
  } catch {
    return { codes: {} };
  }
}

/** Write a JSON file that only its owner can read: a temporary file with mode 0600, renamed into place. */
function writeSecureJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, file);
}

function randomCode(): string {
  let code = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/**
 * The pairing code of a sender. A sender that already has a pending code gets the same one back with created false.
 */
export function issuePairingCode(
  platform: string,
  senderId: string,
  paths: PairingPaths = pairingPaths(platform),
): { code: string; created: boolean } {
  const pending = readPending(paths.pendingFile);
  const existing = Object.entries(pending.codes).find(([, entry]) => entry.senderId === senderId);
  if (existing) return { code: existing[0], created: false };

  let code = randomCode();
  while (pending.codes[code] !== undefined) code = randomCode();
  pending.codes[code] = { senderId };
  writeSecureJson(paths.pendingFile, pending);
  return { code, created: true };
}

export type ApprovalResult = { ok: true; senderId: string } | { ok: false; error: string };

/** Add the sender of a pending code to the allow file. An unknown code is refused and leaves every file unchanged. */
export function approvePairing(
  platform: string,
  code: string,
  paths: PairingPaths = pairingPaths(platform),
): ApprovalResult {
  const key = code.trim().toUpperCase();
  const pending = readPending(paths.pendingFile);
  const entry = pending.codes[key];
  if (entry === undefined) return { ok: false, error: `no pending pairing code ${key} for ${platform}` };

  const allowed = readAllowedSenders(paths.allowFile);
  if (!allowed.includes(entry.senderId)) allowed.push(entry.senderId);
  writeSecureJson(paths.allowFile, { senders: allowed });

  delete pending.codes[key];
  writeSecureJson(paths.pendingFile, pending);
  return { ok: true, senderId: entry.senderId };
}

function readAllowedSenders(file: string): string[] {
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
    const senders = typeof parsed === "object" && parsed !== null ? (parsed as { senders?: unknown }).senders : undefined;
    return Array.isArray(senders) ? senders.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Send the pairing code for a sender that is not allowed. Only the first request for a sender is sent; repeats
 * return null so an unknown sender cannot flood the owner.
 */
export async function requestPairing(
  adapter: PlatformAdapter,
  senderId: string,
  paths: PairingPaths = pairingPaths(adapter.id),
): Promise<NotificationResult | null> {
  const { code, created } = issuePairingCode(adapter.id, senderId, paths);
  if (!created) return null;
  return adapter.send({
    event: "ask-user-question",
    sessionId: "pairing",
    message: `Pairing code for ${adapter.id} sender ${senderId}: ${code}. Approve with: omc notify pair approve ${adapter.id} ${code}`,
    timestamp: new Date().toISOString(),
  });
}
