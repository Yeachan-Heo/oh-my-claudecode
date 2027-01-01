/**
 * Pairing of an unknown chat sender. The first message from a sender that is not allowed gets a pairing code; the
 * code is sent through the adapter's send to the owner. `omc notify pair approve <platform> <code>` adds the sender to
 * the platform's allow file (0600), records the grant date under `granted`, and drops the code. A wrong code changes nothing.
 *
 * Limits per platform: at most PAIRING_MAX_PENDING pending codes, each valid for PAIRING_WINDOW_MS; a sender gets at
 * most one pairing message per PAIRING_WINDOW_MS. A full list refuses new senders until a code expires or is approved.
 */

import { randomInt } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { acquireFileLockSync, releaseFileLockSync } from "../../lib/file-lock.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import type { NotificationResult } from "../types.js";
import { allowFilePath, senderKey } from "./inbound.js";
import type { PlatformAdapter } from "./registry.js";
import { writeSecureJson } from "./secure-json.js";

export const PAIRING_CODE_LENGTH = 6;
/** Upper-case letters and digits without the look-alikes 0, O, 1, I and L. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIRING_MAX_PENDING = 10;
/** A pending code expires, and a sender is sent at most one pairing message, within this window (milliseconds). */
export const PAIRING_WINDOW_MS = 60 * 60 * 1000;
/** Longest sender id shown to the owner. */
const MAX_SHOWN_SENDER_CHARS = 64;
/** The last-used mark of a sender is rewritten at most once within this window (milliseconds). */
const LAST_USED_WRITE_MS = 60 * 60 * 1000;
/** Sender ids made only of these characters are shown as they are; any other id is shown as a JSON string. */
const PLAIN_SENDER = /^[A-Za-z0-9._:@+-]+$/;
/** Wait for a pairing file's lock this long (milliseconds) before failing the write. */
const PAIRING_LOCK_TIMEOUT_MS = 5000;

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
  /** Time of the last pairing message per sender id. */
  lastSent: Record<string, number>;
}

/** Raised when another process holds a pairing file's lock for longer than PAIRING_LOCK_TIMEOUT_MS. Nothing is written then. */
export class PairingFileBusyError extends Error {
  readonly file: string;

  constructor(file: string) {
    super(`pairing file is locked by another process: ${file}`);
    this.name = "PairingFileBusyError";
    this.file = file;
  }
}

/**
 * Runs `fn` while holding the lock of one pairing file, so two writers cannot interleave a read and a write of it. Callers
 * nest locks only in the order pending, allow, seen, so no two writers wait on each other.
 */
function withPairingLock<T>(file: string, fn: () => T): T {
  const handle = acquireFileLockSync(`${file}.lock`, { timeoutMs: PAIRING_LOCK_TIMEOUT_MS });
  if (handle === null) throw new PairingFileBusyError(file);
  try {
    return fn();
  } finally {
    releaseFileLockSync(handle);
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** Read the pending file, dropping every entry older than the window; a broken file reads as empty. */
function readPending(file: string, now: number): PendingFile {
  const pending: PendingFile = { codes: {}, lastSent: {} };
  if (!existsSync(file)) return pending;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return pending;
  }
  const fresh = (at: unknown): at is number => typeof at === "number" && now - at >= 0 && now - at < PAIRING_WINDOW_MS;
  for (const [code, entry] of Object.entries(recordOf(recordOf(parsed).codes))) {
    const { senderId, createdAt } = recordOf(entry);
    if (typeof senderId === "string" && fresh(createdAt)) pending.codes[code] = { senderId, createdAt };
  }
  for (const [senderId, at] of Object.entries(recordOf(recordOf(parsed).lastSent))) {
    if (fresh(at)) pending.lastSent[senderId] = at;
  }
  return pending;
}

/** The sender id as the owner sees it: characters outside a safe set become "?", and the length is capped. */
function displaySenderId(senderId: string): string {
  return senderId.replace(/[^A-Za-z0-9._@:+-]/g, "?").slice(0, MAX_SHOWN_SENDER_CHARS);
}

function randomCode(): string {
  let code = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/**
 * The pairing code of a sender. A sender that already has a pending code gets the same one back with created false.
 * Returns null when the platform's pending list is full or the sender was sent a pairing message within the window.
 */
export function issuePairingCode(
  platform: string,
  senderId: string,
  paths: PairingPaths = pairingPaths(platform),
  now: number = Date.now(),
): { code: string; created: boolean } | null {
  return withPairingLock(paths.pendingFile, (): { code: string; created: boolean } | null => {
    const pending = readPending(paths.pendingFile, now);
    const existing = Object.entries(pending.codes).find(([, entry]) => entry.senderId === senderId);
    if (existing) return { code: existing[0], created: false };
    if (Object.keys(pending.codes).length >= PAIRING_MAX_PENDING) return null;
    if (Object.hasOwn(pending.lastSent, senderId)) return null;

    let code = randomCode();
    while (pending.codes[code] !== undefined) code = randomCode();
    pending.codes[code] = { senderId, createdAt: now };
    pending.lastSent[senderId] = now;
    writeSecureJson(paths.pendingFile, pending);
    return { code, created: true };
  });
}

export type ApprovalResult = { ok: true; senderId: string } | { ok: false; error: string };

/**
 * Add the sender of a pending code to the allow file. An unknown or expired code is refused and leaves every file
 * unchanged.
 */
export function approvePairing(
  platform: string,
  code: string,
  paths: PairingPaths = pairingPaths(platform),
  now: number = Date.now(),
): ApprovalResult {
  try {
    return withPairingLock(paths.pendingFile, () =>
      withPairingLock(paths.allowFile, (): ApprovalResult => {
        const key = code.trim().toUpperCase();
        const pending = readPending(paths.pendingFile, now);
        const entry = Object.hasOwn(pending.codes, key) ? pending.codes[key] : undefined;
        if (entry === undefined) return { ok: false, error: `no pending pairing code ${key} for ${platform}, or it expired` };

        // A file that exists but does not parse is refused, not replaced: its senders and other keys are kept.
        const allow = readAllowFile(paths.allowFile);
        if (allow === undefined) {
          return { ok: false, error: `${paths.allowFile} does not parse; fix or remove it, then approve again` };
        }
        const allowed = [...allow.senders];
        if (!allowed.includes(entry.senderId)) allowed.push(entry.senderId);
        const granted = { ...stringMarks(allow.rest.granted), [entry.senderId]: new Date(now).toISOString() };
        writeSecureJson(paths.allowFile, { ...allow.rest, senders: allowed, granted });

        delete pending.codes[key];
        writeSecureJson(paths.pendingFile, pending);
        return { ok: true, senderId: entry.senderId };
      }),
    );
  } catch (error) {
    if (error instanceof PairingFileBusyError) {
      return { ok: false, error: `${error.file} is locked by another process; nothing was approved. Run approve again.` };
    }
    throw error;
  }
}

/** The allow file's senders and its other keys; undefined when the file exists but does not parse. */
function readAllowFile(file: string): { senders: string[]; rest: Record<string, unknown> } | undefined {
  if (!existsSync(file)) return { senders: [], rest: {} };
  try {
    const { senders, ...rest } = recordOf(JSON.parse(readFileSync(file, "utf-8")));
    return { senders: Array.isArray(senders) ? senders.filter((item): item is string => typeof item === "string") : [], rest };
  } catch {
    return undefined;
  }
}

/** The string values of a JSON object such as `granted` or `seen`; anything else reads as no marks. */
function stringMarks(value: unknown): Record<string, string> {
  const marks: Record<string, string> = {};
  for (const [senderId, at] of Object.entries(recordOf(value))) {
    if (typeof at === "string") marks[senderId] = at;
  }
  return marks;
}

/** The mark stored for a sender, matched the way the sender gate matches (IRC ignores case); null when none. */
function markFor(marks: Record<string, string>, platform: string, senderId: string): string | null {
  const key = senderKey(platform, senderId);
  const found = Object.keys(marks).find((id) => senderKey(platform, id) === key);
  return found === undefined ? null : marks[found];
}

/** Directory of the notify state. `env.OMC_HOME` picks the root, the same way the state root does. */
function notifyDir(env: NodeJS.ProcessEnv): string {
  const home = env.OMC_HOME?.trim();
  return home ? join(home, "state", "notify") : getGlobalOmcStatePath("notify");
}

/** The object in a JSON file; undefined when the file exists but does not parse. A missing file reads as an empty object. */
function readObject(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return {};
  try {
    return recordOf(JSON.parse(readFileSync(file, "utf-8")));
  } catch {
    return undefined;
  }
}

/** The last-used marks of a platform; undefined when the file exists but does not parse. */
function readSeen(file: string): Record<string, string> | undefined {
  const parsed = readObject(file);
  return parsed === undefined ? undefined : stringMarks(parsed);
}

/** Shown by the owner's pairing list: one allowed sender of a platform. */
export interface PairedSender {
  platform: string;
  sender: string;
  /** ISO time the sender was granted; null for an entry written before the grant date was recorded. */
  granted: string | null;
  /** ISO time the sender's last accepted message was recorded; null when none was recorded. */
  lastUsed: string | null;
}

/** Every allowed sender in the allow files, and the files that do not parse. */
export function listPairings(env: NodeJS.ProcessEnv = process.env): { entries: PairedSender[]; unreadable: string[] } {
  const dir = notifyDir(env);
  const entries: PairedSender[] = [];
  const unreadable: string[] = [];
  if (!existsSync(dir)) return { entries, unreadable };
  for (const name of readdirSync(dir).sort()) {
    const match = /^allow-(.+)\.json$/.exec(name);
    if (match === null) continue;
    const platform = match[1];
    const allowFile = join(dir, name);
    const allow = readAllowFile(allowFile);
    if (allow === undefined) {
      unreadable.push(allowFile);
      continue;
    }
    const seenFile = join(dir, `seen-${platform}.json`);
    const seen = readSeen(seenFile);
    if (seen === undefined) unreadable.push(seenFile);
    const granted = stringMarks(allow.rest.granted);
    for (const sender of allow.senders) {
      entries.push({
        platform,
        sender,
        granted: markFor(granted, platform, sender),
        lastUsed: seen === undefined ? null : markFor(seen, platform, sender),
      });
    }
  }
  return { entries, unreadable };
}

/**
 * The outcome of revokePairing. `revoked-seen-unreadable` means the sender is removed from the allow file, but the last-used
 * file does not parse or cannot be read, so it was left as it is.
 */
export type RevokeResult = "revoked" | "revoked-seen-unreadable" | "not-found" | "unreadable" | "locked";

/**
 * Remove a sender from the platform's allow file, with its grant date and last-used mark. An allow file that does not parse
 * blocks the removal and nothing is written; a last-used file that does not parse does not block it. Nothing is written when
 * the sender is not in the allow file.
 */
export function revokePairing(platform: string, senderId: string, env: NodeJS.ProcessEnv = process.env): RevokeResult {
  const dir = notifyDir(env);
  const allowFile = join(dir, `allow-${platform}.json`);
  const seenFile = join(dir, `seen-${platform}.json`);
  try {
    return withPairingLock(allowFile, () =>
      withPairingLock(seenFile, (): RevokeResult => {
        const allow = readAllowFile(allowFile);
        if (allow === undefined) return "unreadable";
        const key = senderKey(platform, senderId);
        const same = (id: string): boolean => senderKey(platform, id) === key;
        if (!allow.senders.some(same)) return "not-found";

        const granted = stringMarks(allow.rest.granted);
        const kept = Object.fromEntries(Object.entries(granted).filter(([id]) => !same(id)));
        const next: Record<string, unknown> = { ...allow.rest, senders: allow.senders.filter((id) => !same(id)) };
        if (Object.keys(kept).length > 0) next.granted = kept;
        else delete next.granted;
        writeSecureJson(allowFile, next);

        const seen = readSeen(seenFile);
        if (seen === undefined) return "revoked-seen-unreadable";
        if (Object.keys(seen).some(same)) {
          writeSecureJson(seenFile, Object.fromEntries(Object.entries(seen).filter(([id]) => !same(id))));
        }
        return "revoked";
      }),
    );
  } catch (error) {
    if (error instanceof PairingFileBusyError) return "locked";
    throw error;
  }
}

/** The last time a sender's message was recorded on a platform, as an ISO string; null when none or the file is unreadable. */
export function lastUsedOf(platform: string, senderId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const seen = readSeen(join(notifyDir(env), `seen-${platform}.json`));
  return seen === undefined ? null : markFor(seen, platform, senderId);
}

/**
 * Record that a sender's message was accepted. The mark is rewritten at most once per hour per sender. Throws when the
 * seen file exists but does not parse, so the caller can log it: the message itself is not affected.
 */
export function recordSenderUse(
  platform: string,
  senderId: string,
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = join(notifyDir(env), `seen-${platform}.json`);
  withPairingLock(file, () => {
    const seen = readSeen(file);
    if (seen === undefined) throw new Error(`${file} does not parse`);
    const last = markFor(seen, platform, senderId);
    const age = last === null ? Number.NaN : now - Date.parse(last);
    if (age >= 0 && age < LAST_USED_WRITE_MS) return;
    const key = senderKey(platform, senderId);
    const next = Object.fromEntries(Object.entries(seen).filter(([id]) => senderKey(platform, id) !== key));
    next[senderId] = new Date(now).toISOString();
    writeSecureJson(file, next);
  });
}

/** The sender id as typed or listed: a plain id is shown as it is, any other id as a JSON string with DEL and non-ASCII escaped. */
export function formatSender(id: string): string {
  if (PLAIN_SENDER.test(id)) return id;
  return JSON.stringify(id).replace(/[\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Reads what formatSender wrote. Text that starts with a quote is a JSON string; other text is taken as it is. */
export function parseSender(text: string): string {
  if (!text.startsWith('"')) return text;
  try {
    return JSON.parse(text) as string;
  } catch {
    return text;
  }
}

/** Forget a code that was not delivered, and the sender's last-sent mark, so the sender can ask again. */
function discardPairingCode(paths: PairingPaths, code: string, senderId: string, now: number): void {
  withPairingLock(paths.pendingFile, () => {
    const pending = readPending(paths.pendingFile, now);
    delete pending.codes[code];
    delete pending.lastSent[senderId];
    writeSecureJson(paths.pendingFile, pending);
  });
}

/**
 * Send the pairing code for a sender that is not allowed. A repeat within the window, or a full pending list, returns
 * null so an unknown sender cannot flood the owner.
 */
export async function requestPairing(
  adapter: PlatformAdapter,
  senderId: string,
  paths: PairingPaths = pairingPaths(adapter.id),
  now: number = Date.now(),
): Promise<NotificationResult | null> {
  if (adapter.allowsPairing === false) return null;
  const issued = issuePairingCode(adapter.id, senderId, paths, now);
  if (issued === null || !issued.created) return null;
  const { code } = issued;
  let result: NotificationResult;
  try {
    result = await adapter.send({
      event: "ask-user-question",
      sessionId: "pairing",
      message: `Pairing code for ${adapter.id} sender ${displaySenderId(senderId)}: ${code}. Approve with: omc notify pair approve ${adapter.id} ${code}`,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    discardPairingCode(paths, code, senderId, now);
    throw error;
  }
  if (!result.success) discardPairingCode(paths, code, senderId, now);
  return result;
}
