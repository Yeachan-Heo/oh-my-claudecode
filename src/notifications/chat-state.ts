/**
 * State of one chat under the channel state: `<state>/channels/<adapter>/<chat>/`. It holds the persona state (the
 * session generation, the runs per day and the senders), the audit log, the channel memory and the schedules. Files
 * are written atomically; the directory has mode 0700.
 */

import { createHash } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "fs";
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
const MEMORY_FILE = "memory.md";
const AUDIT_DETAIL_LIMIT = 120;
/** Bytes of channel memory read into a turn: the newest ones, from a whole line. */
export const MEMORY_READ_BYTES = 2000;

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

/** Runs of the chat on the local day of `now`. */
export function runsToday(dir: string, now: Date): number {
  return readChatState(dir).runs[localDay(now)] ?? 0;
}

/** Counts one run of the chat on the local day of `now`. */
export function recordRun(dir: string, now: Date): void {
  const state = readChatState(dir);
  const day = localDay(now);
  writeChatState(dir, { ...state, runs: { [day]: (state.runs[day] ?? 0) + 1 } });
}

/**
 * Counts one run against the chat's budget for the local day. Returns false, and counts nothing, when the day's runs
 * already reached the limit.
 */
export function consumeRun(dir: string, now: Date, maxRunsPerDay: number): boolean {
  if (runsToday(dir, now) >= maxRunsPerDay) return false;
  recordRun(dir, now);
  return true;
}

/** The local calendar day, so the budget resets at local midnight. */
function localDay(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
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

/** Adds a line to the channel memory. Line breaks in the text become spaces, so one entry is one line. */
export function appendChannelMemory(dir: string, line: string): void {
  const oneLine = line.replace(/\s*\n\s*/g, " ").trim();
  appendFileSync(join(dir, MEMORY_FILE), `- ${oneLine}\n`, { mode: 0o600 });
}

/**
 * The newest channel memory that fits MEMORY_READ_BYTES. A cut that lands inside a line drops that line, unless the
 * memory is one line without a break.
 */
export function readChannelMemory(dir: string): string {
  const path = join(dir, MEMORY_FILE);
  if (!existsSync(path)) return "";
  const size = statSync(path).size;
  const start = Math.max(0, size - MEMORY_READ_BYTES);
  const tail = readFileSync(path).subarray(start).toString("utf8");
  if (start === 0) return tail;
  // The cut is inside the first line of the tail when the tail has no break before its last line break.
  const body = tail.endsWith("\n") ? tail.slice(0, -1) : tail;
  const firstBreak = body.indexOf("\n");
  return firstBreak === -1 ? tail : tail.slice(firstBreak + 1);
}

/** The tail of the queued turns of each chat directory. Settled tails are removed, so the map holds only busy chats. */
const chatQueues = new Map<string, Promise<void>>();

/** Chats with a queued or running turn. A handoff of the reply listener waits until it is zero. */
export function busyChatCount(): number {
  return chatQueues.size;
}

/**
 * Runs `task` once every task queued before it for the same chat directory has settled. Turns of a chat and its
 * scheduled runs share this queue, so one chat runs one `claude` at a time and a session is never resumed while its
 * first run is still starting.
 */
export function queueChatTurn<T>(dir: string, task: () => Promise<T>): Promise<T> {
  const run = (chatQueues.get(dir) ?? Promise.resolve()).then(task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  chatQueues.set(dir, tail);
  void tail.then(() => {
    if (chatQueues.get(dir) === tail) chatQueues.delete(dir);
  });
  return run;
}

/** The last `limit` entries of the audit log, oldest first. */
export function readAudit(dir: string, limit: number): AuditEntry[] {
  const path = join(dir, AUDIT_FILE);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n").filter((line) => line !== "");
  return lines.slice(-limit).map((line) => JSON.parse(line) as AuditEntry);
}
