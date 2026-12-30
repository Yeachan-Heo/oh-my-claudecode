/**
 * Room tools: room_events reads the messages a room recorded while it stayed silent, room_send writes to the room.
 * Opt-in group `channels` (OMC_ENABLE_TOOLS). The rooms are notifications.reply.rooms, read only while OMC_ROOM_EVENTS=1;
 * a room outside that list is refused before any read or request. room_send goes through the configured chat of the
 * platform (channel-actions), so the room must be the chat the notification config names. The events are framed as
 * untrusted output.
 */
import type { ToolDef } from "../mcp/tool-registry.js";
export declare const roomTools: ToolDef[];
