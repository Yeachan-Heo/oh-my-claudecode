/**
 * Rooms: chats whose messages are recorded for the agent to read, and never injected into a session or answered
 * automatically. Each room keeps the newest `historyLimit` messages of its route in one JSON-lines file under the
 * state root. Every message has a cursor (1, 2, ...), so a reader gets only the messages after the cursor it holds.
 * The functions take the directory, so the daemon and the tools share one layout and tests use a temporary one.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { lockPathFor, withFileLockSync } from "../lib/file-lock.js";
import { getGlobalOmcStateRoot } from "../utils/paths.js";
import type { ReplyRoute } from "./types.js";

const ROOM_PLATFORMS: readonly string[] = ["telegram", "discord-bot", "slack-bot"];
const CHAT_ID = /^[A-Za-z0-9_-]+$/;

/** One recorded message of a room. Its text is untrusted: readers frame it as data. */
export interface RoomEvent {
  cursor: number;
  platform: string;
  chat: string;
  senderId: string;
  sender: string;
  messageId: string;
  text: string;
  at: string;
}

export type RoomEventInput = Omit<RoomEvent, "cursor" | "at">;

/** A room id is `platform:chat`, the same key the route's conversation uses for scope "chat". */
export function splitRoom(room: string): { platform: string; chat: string } {
  const at = room.indexOf(":");
  return at < 0 ? { platform: room, chat: "" } : { platform: room.slice(0, at), chat: room.slice(at + 1) };
}

/** The directory of the room files: the state root's rooms folder. */
export function roomsDir(): string {
  return join(getGlobalOmcStateRoot(), "rooms");
}

/** The file of one room, named by platform and chat id: `telegram--100.jsonl` for `telegram:-100`. */
export function roomFileName(room: string): string {
  const { platform, chat } = splitRoom(room);
  return `${platform}-${chat}.jsonl`;
}

function roomKey(route: ReplyRoute): string {
  return `${route.platform}:${route.chat}`;
}

/** The chats the Discord and Slack listeners read: the configured channel of each, when it is set. */
export interface ListenedChats {
  discordChannelId?: string;
  slackChannelId?: string;
}

/**
 * Validate `notifications.reply.rooms`: platform:chat strings of a chat platform, each once. A room is refused when it
 * would never record a message: it is also a route with activation "always"; it has no route; its route targets a
 * session, which has no pane until one registers; or it is a Discord or Slack channel other than the one the listener
 * reads (a channel that is not configured is not read at all).
 */
export function parseRooms(raw: unknown, routes: readonly ReplyRoute[], listened: ListenedChats = {}): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("notifications.reply.rooms must be an array");
  const rooms: string[] = [];
  raw.forEach((entry, index) => {
    const field = `notifications.reply.rooms[${index}]`;
    if (typeof entry !== "string") throw new Error(`${field} must be a platform:chat string`);
    const { platform, chat } = splitRoom(entry);
    if (!ROOM_PLATFORMS.includes(platform) || !CHAT_ID.test(chat)) {
      throw new Error(
        `${field} must be telegram:<chat>, discord-bot:<channel> or slack-bot:<channel>, with letters, digits, _ or -`,
      );
    }
    if (rooms.includes(entry)) throw new Error(`${field} names ${entry} twice`);
    if (routes.some((route) => roomKey(route) === entry && route.activation === "always")) {
      throw new Error(`${field}: ${entry} is a route with activation always; a room cannot also be always-on`);
    }
    const roomRoutes = routes.filter((route) => roomKey(route) === entry);
    if (roomRoutes.length === 0) {
      throw new Error(`${field}: ${entry} has no route, so no message would reach the room`);
    }
    if (roomRoutes.some((route) => route.target.session !== undefined)) {
      throw new Error(`${field}: ${entry} has a session target; a room is recorded only through a pane target`);
    }
    if (platform === "discord-bot" && chat !== listened.discordChannelId) {
      throw new Error(`${field}: ${entry} is not the Discord channel the reply listener reads`);
    }
    if (platform === "slack-bot" && chat !== listened.slackChannelId) {
      throw new Error(`${field}: ${entry} is not the Slack channel the reply listener reads`);
    }
    rooms.push(entry);
  });
  return rooms;
}

/** The routes with visibleReplies "message_tool" for the chats that are rooms, "auto" for the others. */
export function markRoomRoutes(routes: readonly ReplyRoute[], rooms: readonly string[]): ReplyRoute[] {
  return routes.map((route): ReplyRoute => ({
    ...route,
    visibleReplies: rooms.includes(roomKey(route)) ? "message_tool" : "auto",
  }));
}

function roomPath(dir: string, room: string): string {
  return join(dir, roomFileName(room));
}

function readRoomFile(file: string): RoomEvent[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as RoomEvent];
      } catch {
        return [];
      }
    });
}

/**
 * Append one message to a room and keep the newest `historyLimit`. The read and the rewrite run under the room's file
 * lock, so two processes cannot take the same cursor. The file is rewritten through a temporary file, so a reader never
 * sees a half-written line, and it is created with mode 0600. The temporary file is removed when the write fails.
 */
export function appendRoomEvent(dir: string, room: string, historyLimit: number, input: RoomEventInput): RoomEvent {
  const file = roomPath(dir, room);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return withFileLockSync(lockPathFor(file), () => {
    const events = readRoomFile(file);
    const cursor = (events[events.length - 1]?.cursor ?? 0) + 1;
    const event: RoomEvent = { cursor, ...input, at: new Date().toISOString() };
    const kept = [...events, event].slice(-historyLimit);

    const temporary = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, kept.map((item) => `${JSON.stringify(item)}\n`).join(""), { mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    return event;
  }, { timeoutMs: 5_000, staleLockMs: 1_000 });
}

/**
 * The events of a room after `sinceCursor`, oldest first, and the cursor of the newest kept event (`sinceCursor` when
 * the room is empty). A room with no file has no events.
 */
export function readRoomEvents(dir: string, room: string, sinceCursor: number): { events: RoomEvent[]; cursor: number } {
  const all = readRoomFile(roomPath(dir, room));
  const events = all.filter((event) => event.cursor > sinceCursor);
  const cursor = all.length > 0 ? all[all.length - 1].cursor : sinceCursor;
  return { events, cursor };
}
