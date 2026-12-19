/**
 * State of one chat under the channel state: `<state>/channels/<adapter>/<chat>/`. It holds the persona state (the
 * session generation, the runs per day and the senders), the audit log, the channel memory and the schedules. Files
 * are written atomically; the directory has mode 0700.
 */

import { createHash } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";

export interface ChatState {
  /** Raised by `/clear confirm`: a new generation names a new session. */
  generation: number;
  /** Runs per local day (YYYY-MM-DD). Only the current day is kept. */
  runs: Record<string, number>;
  /** Senders in the order of their first message. */
  members: Array<{ id: string; name: string }>;
}

export interface AuditEntry {
  at: string;
  sender: string;
  kind: string;
  outcome: string;
  detail: string;
}

const STATE_FILE = "persona.json";
const AUDIT_FILE = "audit.jsonl";
const AUDIT_DETAIL_LIMIT = 120;

/** A directory name for a chat id: the readable part of the id, then a digest that keeps two ids apart. */
export function chatDirName(chat: string): string {
  const readable = chat
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const digest = createHash("sha256").update(chat).digest("hex").slice(0, 12);
  return readable === "" ? digest : `${readable}-${digest}`;
}

/** The directory of one chat of one adapter, created when missing. */
export function chatDir(stateRoot: string, adapterId: string, chat: string): string {
  const dir = join(stateRoot, "channels", adapterId, chatDirName(chat));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function readChatState(dir: string): ChatState {
  const path = join(dir, STATE_FILE);
  if (!existsSync(path)) return { generation: 0, runs: {}, members: [] };
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ChatState>;
  return {
    generation: parsed.generation ?? 0,
    runs: parsed.runs ?? {},
    members: parsed.members ?? [],
  };
}

export function writeChatState(dir: string, state: ChatState): void {
  atomicWriteJsonSync(join(dir, STATE_FILE), state);
}

/** The session of a chat: one per chat and generation, the same for every sender in it. */
export function sessionKeyFor(adapterId: string, chat: string, generation: number): string {
  return `${adapterId}:${chat}#${generation}`;
}

/** Appends one entry to the audit log. The detail is cut, so a long error text cannot fill the log. */
export function appendAudit(dir: string, entry: Omit<AuditEntry, "at">, now: Date): void {
  const line: AuditEntry = { at: now.toISOString(), ...entry, detail: entry.detail.slice(0, AUDIT_DETAIL_LIMIT) };
  appendFileSync(join(dir, AUDIT_FILE), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

/** The last `limit` entries of the audit log, oldest first. */
export function readAudit(dir: string, limit: number): AuditEntry[] {
  const path = join(dir, AUDIT_FILE);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n").filter((line) => line !== "");
  return lines.slice(-limit).map((line) => JSON.parse(line) as AuditEntry);
}
