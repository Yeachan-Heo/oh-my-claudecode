/**
 * Inbox of messages from the chats named in followThrough.sources. The reply listener writes one row for each
 * text message from such a chat; `omc commitments batch` and `scan` read rows after the ledger cursor. The table
 * lives in the ingress queue database, so both readers share one file. Rows stay after they are read, so `propose`
 * can check the sender of a source it is given; the table is bounded: the oldest rows are dropped beyond
 * INBOX_MAX_ROWS.
 */

import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { ingressQueuePath } from "../../notifications/channel-state.js";
import { getFollowThroughConfig } from "../../notifications/config.js";
import type { InboundMessage } from "../../notifications/inbound-router.js";
import { followThroughEnabled, type SourceChannel } from "./store.js";

export const INBOX_MAX_ROWS = 500;

const requireFromHere = createRequire(import.meta.url);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS followthrough_inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  chat TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  text TEXT NOT NULL,
  ts TEXT NOT NULL
);
`;

export interface InboxRow {
  id: number;
  channel: SourceChannel;
  chat: string;
  messageId: string;
  senderId: string;
  text: string;
  ts: string;
}

/** One message as the listener captures it; `senderId` is the platform id, never a display name. */
export interface CapturedMessage {
  channel: SourceChannel;
  chat: string;
  messageId: string;
  senderId: string;
  text: string;
}

export interface Inbox {
  append(message: CapturedMessage, ts: string): void;
  since(cursor: number, limit: number): InboxRow[];
  /** The newest row for one message, whether or not it was read. */
  find(channel: SourceChannel, chat: string, messageId: string): InboxRow | undefined;
  close(): void;
}

interface InboxRecord {
  id: number;
  channel: SourceChannel;
  chat: string;
  message_id: string;
  sender_id: string;
  text: string;
  ts: string;
}

function toRow(record: InboxRecord): InboxRow {
  return {
    id: record.id,
    channel: record.channel,
    chat: record.chat,
    messageId: record.message_id,
    senderId: record.sender_id,
    text: record.text,
    ts: record.ts,
  };
}

/** Opens (creating if needed) the inbox in the database at `file`. Pass ":memory:" for a throwaway inbox. */
export function openInbox(file: string): Inbox {
  const persistent = file !== ":memory:";
  if (persistent) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });

  // Loaded lazily: the switch-off path never touches the native module.
  const Database = requireFromHere("better-sqlite3") as typeof BetterSqlite3;
  const db = new Database(file);
  if (persistent) chmodSync(file, 0o600);
  db.exec(SCHEMA);

  const insert = db.prepare(
    "INSERT INTO followthrough_inbox (channel, chat, message_id, sender_id, text, ts) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const prune = db.prepare(
    "DELETE FROM followthrough_inbox WHERE id <= (SELECT id FROM followthrough_inbox ORDER BY id DESC LIMIT 1 OFFSET ?)",
  );
  const readSince = db.prepare<[number, number], InboxRecord>(
    "SELECT id, channel, chat, message_id, sender_id, text, ts FROM followthrough_inbox WHERE id > ? ORDER BY id LIMIT ?",
  );
  const lookup = db.prepare<[string, string, string], InboxRecord>(
    "SELECT id, channel, chat, message_id, sender_id, text, ts FROM followthrough_inbox WHERE channel = ? AND chat = ? AND message_id = ? ORDER BY id DESC LIMIT 1",
  );

  return {
    append(message, ts) {
      insert.run(message.channel, message.chat, message.messageId, message.senderId, message.text, ts);
      prune.run(INBOX_MAX_ROWS);
    },
    since(cursor, limit) {
      return readSince.all(cursor, limit).map(toRow);
    },
    find(channel, chat, messageId) {
      const record = lookup.get(channel, chat, messageId);
      return record ? toRow(record) : undefined;
    },
    close() {
      db.close();
    },
  };
}

/**
 * Stores a message when its chat is in `sources`. Returns false for a chat that is not a source or a message
 * without text. Sources are read as `<channel>:<chat>`, the form the ledger uses.
 */
export function captureMessage(
  message: CapturedMessage,
  sources: readonly string[],
  inbox: Inbox,
  now: Date,
): boolean {
  if (!sources.includes(`${message.channel}:${message.chat}`)) return false;
  if (message.text.trim() === "") return false;
  inbox.append(message, now.toISOString());
  return true;
}

const CHANNEL_BY_PLATFORM: Record<InboundMessage["platform"], SourceChannel> = {
  telegram: "tg",
  "discord-bot": "dc",
  "slack-bot": "sl",
};

let sharedInbox: Inbox | null = null;

/** The inbox of the ingress queue database, opened on first use by the reply listener and the CLI. */
export function openSharedInbox(): Inbox {
  if (!sharedInbox) sharedInbox = openInbox(ingressQueuePath());
  return sharedInbox;
}

/**
 * Called by the reply listener for each inbound message, before any reply routing. Does nothing unless
 * OMC_FOLLOW_THROUGH=1. A failure is reported and never stops the reply path.
 */
export function noteFollowThroughMessage(message: InboundMessage, report: (line: string) => void): void {
  noteFollowThroughText(
    CHANNEL_BY_PLATFORM[message.platform],
    message.chat,
    message.messageId,
    message.senderId,
    message.text,
    report,
  );
}

/** The same capture for a platform whose listener does not build an InboundMessage (Lark). */
export function noteFollowThroughText(
  channel: SourceChannel,
  chat: string,
  messageId: string,
  senderId: string,
  text: string,
  report: (line: string) => void,
): void {
  if (!followThroughEnabled()) return;
  try {
    captureMessage(
      { channel, chat, messageId, senderId, text },
      getFollowThroughConfig().sources,
      openSharedInbox(),
      new Date(),
    );
  } catch (error) {
    report(`WARN: Failed to record follow-through message: ${error instanceof Error ? error.message : String(error)}`);
  }
}
