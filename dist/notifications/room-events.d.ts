/**
 * Rooms: chats whose messages are recorded for the agent to read, and never injected into a session or answered
 * automatically. Each room keeps the newest `historyLimit` messages of its route in one JSON-lines file under the
 * state root. Every message has a cursor (1, 2, ...), so a reader gets only the messages after the cursor it holds.
 * The functions take the directory, so the daemon and the tools share one layout and tests use a temporary one.
 */
import type { ReplyRoute } from "./types.js";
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
export declare function splitRoom(room: string): {
    platform: string;
    chat: string;
};
/** The directory of the room files: the state root's rooms folder. */
export declare function roomsDir(): string;
/** The file of one room, named by platform and chat id: `telegram--100.jsonl` for `telegram:-100`. */
export declare function roomFileName(room: string): string;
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
export declare function parseRooms(raw: unknown, routes: readonly ReplyRoute[], listened?: ListenedChats): string[];
/** The routes with visibleReplies "message_tool" for the chats that are rooms, "auto" for the others. */
export declare function markRoomRoutes(routes: readonly ReplyRoute[], rooms: readonly string[]): ReplyRoute[];
/**
 * Append one message to a room and keep the newest `historyLimit`. The read and the rewrite run under the room's file
 * lock, so two processes cannot take the same cursor. The file is rewritten through a temporary file, so a reader never
 * sees a half-written line, and it is created with mode 0600. The temporary file is removed when the write fails.
 */
export declare function appendRoomEvent(dir: string, room: string, historyLimit: number, input: RoomEventInput): RoomEvent;
/**
 * The events of a room after `sinceCursor`, oldest first, and the cursor of the newest kept event (`sinceCursor` when
 * the room is empty). A room with no file has no events.
 */
export declare function readRoomEvents(dir: string, room: string, sinceCursor: number): {
    events: RoomEvent[];
    cursor: number;
};
