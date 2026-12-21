import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseReplyRoutes } from "../inbound-router.js";
import { appendRoomEvent, markRoomRoutes, parseRooms, readRoomEvents, roomFileName } from "../room-events.js";

const ROOM = "telegram:-100";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omc-rooms-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function event(n: number) {
  return { platform: "telegram", chat: "-100", senderId: "42", sender: "Ala", messageId: String(n), text: `m${n}` };
}

describe("room ring file", () => {
  it("keeps the newest 50 of 60 events when the history limit is 50", () => {
    for (let n = 1; n <= 60; n++) appendRoomEvent(dir, ROOM, 50, event(n));

    const { events, cursor } = readRoomEvents(dir, ROOM, 0);
    expect(events).toHaveLength(50);
    expect(events[0].text).toBe("m11");
    expect(events[49].text).toBe("m60");
    expect(cursor).toBe(60);
  });

  it("returns only the events after the cursor, and the cursor of the newest one", () => {
    for (let n = 1; n <= 3; n++) appendRoomEvent(dir, ROOM, 50, event(n));
    const first = readRoomEvents(dir, ROOM, 0);
    expect(first.events.map((e) => e.text)).toEqual(["m1", "m2", "m3"]);

    appendRoomEvent(dir, ROOM, 50, event(4));
    const next = readRoomEvents(dir, ROOM, first.cursor);
    expect(next.events.map((e) => e.text)).toEqual(["m4"]);
    expect(next.cursor).toBe(4);
    expect(readRoomEvents(dir, ROOM, next.cursor)).toEqual({ events: [], cursor: 4 });
  });

  it("reads nothing from a room with no file", () => {
    expect(readRoomEvents(dir, "telegram:-999", 0)).toEqual({ events: [], cursor: 0 });
  });

  it("names the file after the platform and the chat id", () => {
    expect(roomFileName("telegram:-100")).toBe("telegram--100.jsonl");
  });

  it.skipIf(process.platform === "win32")("writes the file with mode 0600", () => {
    appendRoomEvent(dir, ROOM, 50, event(1));
    expect(statSync(join(dir, roomFileName(ROOM))).mode & 0o777).toBe(0o600);
  });
});

describe("notifications.reply.rooms", () => {
  const routes = parseReplyRoutes([
    { platform: "telegram", chat: "-100", target: { pane: "%7" }, allowFrom: ["42"], activation: "mention" },
    { platform: "discord-bot", chat: "555", target: { pane: "%8" }, allowFrom: ["7"], activation: "always" },
  ]);

  it("reads nothing when rooms is absent", () => {
    expect(parseRooms(undefined, routes)).toEqual([]);
  });

  it("accepts platform:chat entries", () => {
    expect(parseRooms(["telegram:-100"], routes)).toEqual(["telegram:-100"]);
  });

  it("rejects an entry that is not platform:chat, and names its index", () => {
    expect(() => parseRooms(["telegram"], routes)).toThrow("notifications.reply.rooms[0]");
  });

  it("rejects a platform that is not a chat platform", () => {
    expect(() => parseRooms(["email:x"], routes)).toThrow("notifications.reply.rooms[0]");
  });

  it("rejects a chat id with characters outside letters, digits, underscore and dash", () => {
    expect(() => parseRooms(["telegram:-100/../x"], routes)).toThrow("notifications.reply.rooms[0]");
  });

  it("rejects a room that is a route with activation always", () => {
    expect(() => parseRooms(["discord-bot:555"], routes)).toThrow("activation always");
  });

  it("rejects the same room twice", () => {
    expect(() => parseRooms(["telegram:-100", "telegram:-100"], routes)).toThrow("twice");
  });

  it("marks the route of a room message_tool and leaves the other routes auto", () => {
    expect(routes.map((route) => route.visibleReplies)).toEqual(["auto", "auto"]);
    expect(markRoomRoutes(routes, ["telegram:-100"]).map((route) => route.visibleReplies)).toEqual(["message_tool", "auto"]);
  });
});
