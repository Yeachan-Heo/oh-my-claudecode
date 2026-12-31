/**
 * Open questions on the chat (opt-in: OMC_NOTIFY_OUTBOX=1). A question that waits for an answer keeps a record under its
 * subject, <global state>/notify-open/<sha256(subject), 32 characters>.json: the subject, the sessions it belongs to and
 * the chat messages that asked it. When the question is answered or closed, the record goes and each of its messages
 * gets a note, edited in place. Every change to a record holds that record's lock. Nothing here sends a message except
 * the edits of noteSettled, and a write that fails never stops the notification that caused it.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { lockPathFor, withFileLockSync } from "../lib/file-lock.js";
import { getGlobalOmcStatePath } from "../utils/paths.js";
import { offRecordMarkerExists } from "../../scripts/lib/off-record-gate.mjs";
import { chatConfigFor, replyDestination } from "./chat-delivery.js";
import type { ChatPlatform } from "./chat-outbox.js";
import { maskedQueueBody } from "./outbox.js";
import type { NotificationEvent } from "./types.js";

export type AlertOutcome = "answered" | "closed";

/** A chat message that asked an open question: the platform's message id and the text it was sent with, masked. */
export interface OpenMessage {
  platform: ChatPlatform;
  target: string;
  event: NotificationEvent | "channel-block";
  messageId: string;
  text: string;
}

interface AlertRecord {
  v: 1;
  id: string;
  subject: string;
  createdAt: string;
  sessionIds: string[];
  messages: OpenMessage[];
}

const ALERT_DIR = "notify-open";
const RECORD_KEEP_MS = 24 * 60 * 60 * 1000;
const LOCK_WAIT_MS = 2_000;
/** Waits before the second and the third try of an edit. */
const EDIT_WAITS_MS = [2_000, 5_000];
const NOTES: Record<AlertOutcome, string> = {
  answered: "✅ Answered. No reply is needed.",
  closed: "Closed. No reply is needed.",
};

function alertDir(): string {
  return getGlobalOmcStatePath(ALERT_DIR);
}

function recordFile(subject: string): string {
  return join(alertDir(), `${createHash("sha256").update(subject).digest("hex").slice(0, 32)}.json`);
}

/** The record in a file, or undefined when the file is missing, unreadable or not a record of this version. */
function readRecord(file: string): AlertRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Partial<AlertRecord>;
  return record.v === 1 &&
    typeof record.id === "string" &&
    typeof record.subject === "string" &&
    typeof record.createdAt === "string" &&
    Array.isArray(record.sessionIds) &&
    Array.isArray(record.messages)
    ? (value as AlertRecord)
    : undefined;
}

/** Writes a record atomically, with the mode 0600 the record requires. */
function writeRecord(file: string, record: AlertRecord): void {
  atomicWriteFileSync(file, `${JSON.stringify(record)}\n`, undefined, undefined, true);
}

function removeQuietly(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}

/** Removes the records created more than a day ago. A record that cannot be read is left alone. */
function pruneOld(now: number): void {
  for (const name of readdirSync(alertDir())) {
    if (!name.endsWith(".json")) continue;
    const file = join(alertDir(), name);
    const record = readRecord(file);
    if (record !== undefined && now - Date.parse(record.createdAt) > RECORD_KEEP_MS) removeQuietly(file);
  }
}

/** Masks the message texts the way the chat queue masks its entries. A text that cannot be masked is not stored. */
function maskMessages(messages: OpenMessage[]): OpenMessage[] {
  const kept: OpenMessage[] = [];
  for (const message of messages) {
    const masked = maskedQueueBody({ text: message.text });
    if (typeof masked?.text === "string") kept.push({ ...message, text: masked.text });
  }
  return kept;
}

/**
 * The first line of a graph approval: run, node and activation are identifiers in grave accents. An optional task label leads,
 * then the line of a late message, which the chat queue puts above the text.
 */
const APPROVAL_HEAD_RE =
  /^((?:\[[^\]\n]*\] )?(?:Delayed message, first tried at \d\d:\d\d\.\n)?🔔 Approval required for graph run )`([^`\n]*)` \(node `([^`\n]*)`, activation `([^`\n]*)`\)\./;
/**
 * The first line of a human-ask question: run and node are identifiers in grave accents. An optional task label leads, then the
 * line of a late message, as for APPROVAL_HEAD_RE.
 */
const QUESTION_HEAD_RE = /^((?:\[[^\]\n]*\] )?(?:Delayed message, first tried at \d\d:\d\d\.\n)?Question from graph run )`([^`\n]*)` \(node `([^`\n]*)`\)\./;

/**
 * A Telegram edit carries no formatting, so the markers of the message's template are taken out; the text itself is kept.
 * Other events (ask-user-question, formatter output) lose the bold label at the start of a line and the bold name and code of
 * the footer, wherever they stand. An approval-request or a human-ask is the graph's own text (cli/graph.ts), and its content
 * is free: its `**`, grave accents and fences stay. Only its template goes: the identifiers of the first line lose their grave
 * accents, and a human-ask loses its fence lines (fenceText turns every run of three backticks in the question or the fields
 * into apostrophes, so a line that reads exactly "```" is a fence). Not taken out, as the template cannot be told from the
 * content: the markers of a gate's approval-request, which is free text, and "```" lines in an approval's prompt, which is not
 * fenced. The command of a human-ask's "Answer:" line keeps its grave accents: it is text the user copies.
 */
function plainTelegramText(text: string, event: OpenMessage["event"]): string {
  if (event === "approval-request") return text.replace(APPROVAL_HEAD_RE, "$1$2 (node $3, activation $4).");
  if (event === "human-ask") {
    return text
      .replace(QUESTION_HEAD_RE, "$1$2 (node $3).")
      .split("\n")
      .filter((line) => line !== "```")
      .join("\n");
  }
  return text.replace(/\*\*(tmux|project):\*\* `([^`\n]*)`/g, "$1: $2").replace(/^\*\*([^*\n]+):\*\*/gm, "$1:");
}

/** The text of an edit, cut to the limit, with the note after a blank line. Telegram's text is plain, see plainTelegramText. */
function settledText(message: OpenMessage, outcome: AlertOutcome, limit: number): string {
  const note = NOTES[outcome];
  const plain = message.platform === "telegram" ? plainTelegramText(message.text, message.event) : message.text;
  const room = limit - note.length - 2;
  let body = plain.length <= room ? plain : plain.slice(0, room);
  // Do not keep half of a surrogate pair at the end of the cut.
  if (body.length < plain.length && /[\uD800-\uDBFF]$/.test(body)) body = body.slice(0, -1);
  return `${body}\n\n${note}`;
}

async function logLine(line: string): Promise<void> {
  try {
    const { logReplyListener } = await import("./reply-listener.js");
    logReplyListener(line);
  } catch {
    console.error(line);
  }
}

/** Edits one message with the note. Three tries, two and five seconds apart; the last error is thrown. */
async function editWithNote(message: OpenMessage, outcome: AlertOutcome): Promise<void> {
  const config = chatConfigFor(message.platform, message.target, message.event);
  const destination = config === undefined ? undefined : replyDestination(message.platform, config);
  if (destination === undefined) throw new Error("no destination for the message");
  const text = settledText(message, outcome, destination.textLimit);
  for (const waitMs of [...EDIT_WAITS_MS, undefined]) {
    try {
      await destination.editText(message.messageId, text);
      return;
    } catch (error) {
      if (waitMs === undefined) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

/**
 * Opens the record of a question that is about to be sent: the previous record of the subject is replaced, and its messages
 * are returned, so the caller can note them as closed. Records older than a day are removed first. Sends nothing. Throws
 * when the record cannot be written; the caller then sends the notification without a record.
 */
export function openAlert(subject: string, sessionIds: string[]): { id: string; previous: OpenMessage[] } {
  const now = Date.now();
  mkdirSync(alertDir(), { recursive: true, mode: 0o700 });
  pruneOld(now);
  const file = recordFile(subject);
  const id = randomUUID();
  const previous = withFileLockSync(
    lockPathFor(file),
    () => {
      const old = readRecord(file);
      writeRecord(file, { v: 1, id, subject, createdAt: new Date(now).toISOString(), sessionIds, messages: [] });
      return old?.messages ?? [];
    },
    { timeoutMs: LOCK_WAIT_MS },
  );
  return { id, previous };
}

/** Whether the question with this id is still open: its record exists and holds this id. */
export function isAlertOpen(subject: string, id: string): boolean {
  return readRecord(recordFile(subject))?.id === id;
}

/**
 * Adds the messages a question's send went out with. False when the question was settled meanwhile, so no record of this
 * id is left; the caller then notes the messages at once. Throws when the record cannot be locked or written.
 */
export function addAlertMessages(subject: string, id: string, messages: OpenMessage[]): boolean {
  const file = recordFile(subject);
  return withFileLockSync(
    lockPathFor(file),
    () => {
      const record = readRecord(file);
      if (record === undefined || record.id !== id) return false;
      record.messages.push(...maskMessages(messages));
      writeRecord(file, record);
      return true;
    },
    { timeoutMs: LOCK_WAIT_MS },
  );
}

/**
 * Adds the note of an outcome to each message, edited in place. A message that still fails after three tries gets one line
 * in the log, without the error text, which may carry the bot token in a URL. Never throws.
 */
export async function noteSettled(messages: OpenMessage[], outcome: AlertOutcome): Promise<void> {
  for (const message of messages) {
    try {
      await editWithNote(message, outcome);
    } catch {
      await logLine(`notify: a message of an open question on ${message.platform} was not edited after three tries`);
    }
  }
}

/**
 * Closes a question: its record is removed and its messages get the note. With `id`, only the question with that id is
 * closed, so a late settle does not close a newer question of the same subject. Nothing is edited for a session that is
 * off the record, as nothing of it is sent.
 */
export async function settleAlert(subject: string, outcome: AlertOutcome, options: { id?: string } = {}): Promise<void> {
  const file = recordFile(subject);
  if (!existsSync(file)) return;
  const record = withFileLockSync(
    lockPathFor(file),
    () => {
      const current = readRecord(file);
      if (current === undefined || (options.id !== undefined && current.id !== options.id)) return undefined;
      removeQuietly(file);
      return current;
    },
    { timeoutMs: LOCK_WAIT_MS },
  );
  if (record === undefined || record.sessionIds.some((id) => offRecordMarkerExists(id))) return;
  await noteSettled(record.messages, outcome);
}
