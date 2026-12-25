/**
 * Room tools: room_events reads the messages a room recorded while it stayed silent, room_send writes to the room.
 * Opt-in group `channels` (OMC_ENABLE_TOOLS). The rooms are notifications.reply.rooms, read only while OMC_ROOM_EVENTS=1;
 * a room outside that list is refused before any read or request. room_send goes through the configured chat of the
 * platform (channel-actions), so the room must be the chat the notification config names. The events are framed as
 * untrusted output.
 */

import { z } from "zod";
import type { ToolDef } from "../mcp/tool-registry.js";
import { runChannelAction } from "../notifications/channel-actions.js";
import { defaultChannelHttp } from "../notifications/channel-transports.js";
import { getNotificationConfig, getReplyConfig } from "../notifications/config.js";
import { readRoomEvents, roomsDir, splitRoom, type RoomEvent } from "../notifications/room-events.js";
import { redactTokens } from "../notifications/redact.js";
import { frameUntrusted } from "./tool-output.js";

// The JSON of one room_events result, frame excluded, stays within this many bytes; the oldest events go first.
const EVENTS_CAP_BYTES = 16 * 1024;

const roomEventsSchema = {
  room: z.string().min(1).describe("Room id platform:chat, as listed in notifications.reply.rooms."),
  sinceCursor: z.number().int().min(0).optional().describe("Return only events after this cursor (default 0)."),
};
const roomSendSchema = {
  room: z.string().min(1).describe("Room id platform:chat, as listed in notifications.reply.rooms."),
  text: z.string().min(1).describe("Text to send."),
};
const eventsArgs = z.object(roomEventsSchema);
const sendArgs = z.object(roomSendSchema);

type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function roomList(): string[] {
  return getReplyConfig()?.rooms ?? [];
}

function refusal(text: string): Result {
  return { content: [{ type: "text", text }], isError: true };
}

/** The events as JSON with the cursor; when they do not fit, the oldest go and `dropped` counts them. */
function eventsJson(room: string, cursor: number, events: RoomEvent[]): string {
  let shown = events;
  for (;;) {
    const text = JSON.stringify({ room, cursor, dropped: events.length - shown.length, events: shown });
    if (Buffer.byteLength(text, "utf8") <= EVENTS_CAP_BYTES || shown.length === 0) return text;
    shown = shown.slice(1);
  }
}

async function roomEvents(args: unknown): Promise<Result> {
  const parsed = eventsArgs.safeParse(args);
  if (!parsed.success) return refusal("Invalid arguments: room is required; sinceCursor is a whole number of 0 or more.");
  const { room, sinceCursor = 0 } = parsed.data;
  if (!roomList().includes(room)) return refusal("room-not-allowed");

  const { events, cursor } = readRoomEvents(roomsDir(), room, sinceCursor);
  const body = eventsJson(room, cursor, events);
  return {
    content: [{ type: "text", text: frameUntrusted(body, { tool: "room_events", source: splitRoom(room).platform }) }],
  };
}

async function roomSend(args: unknown): Promise<Result> {
  const parsed = sendArgs.safeParse(args);
  if (!parsed.success) return refusal("Invalid arguments: room and text are required.");
  const { room, text } = parsed.data;
  if (!roomList().includes(room)) return refusal("room-not-allowed");

  const { platform, chat } = splitRoom(room);
  try {
    const result = await runChannelAction(
      { action: "send", channel: platform, target: chat, message: text },
      { config: getNotificationConfig(), http: defaultChannelHttp },
    );
    return { content: [{ type: "text", text: `${room}: ${result}` }] };
  } catch (error) {
    return refusal(redactTokens(`${room}: ${(error as Error).message}`));
  }
}

export const roomTools: ToolDef[] = [
  {
    name: "room_events",
    description:
      "Messages a room recorded while it stayed silent, as JSON with cursor and events. Pass the returned cursor as sinceCursor to read only newer ones.",
    annotations: { readOnlyHint: true },
    schema: roomEventsSchema,
    handler: roomEvents,
  },
  {
    name: "room_send",
    description: "Send text to a room as a message. The room must be listed in notifications.reply.rooms.",
    annotations: { openWorldHint: true },
    schema: roomSendSchema,
    handler: roomSend,
  },
];
