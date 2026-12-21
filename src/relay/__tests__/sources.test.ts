/**
 * Connector platform sources: reply records from Telegram updates (text replies and button presses), Discord messages,
 * and Slack Socket Mode envelopes. Every record carries the id of the message it replies to.
 */
import { describe, expect, it, vi } from "vitest";
import { handleSlackEnvelope, pollDiscord, pollTelegram, telegramRecord, discordRecord } from "../sources.js";

describe("telegram records", () => {
  it("maps a text reply to a registered message", () => {
    const record = telegramRecord(
      {
        update_id: 10,
        message: {
          message_id: 5,
          chat: { id: 42 },
          from: { id: 7, username: "alice" },
          text: "yes",
          reply_to_message: { message_id: 77 },
        },
      },
      "42",
    );
    expect(record).toEqual({ platform: "telegram", chat: "42", reply_to_message_id: "77", sender: "alice", sender_id: "7", text: "yes" });
  });

  it("drops a message that is not a reply, and a reply from another chat", () => {
    expect(telegramRecord({ update_id: 1, message: { message_id: 1, chat: { id: 42 }, text: "hi" } }, "42")).toBeNull();
    expect(
      telegramRecord({ update_id: 2, message: { message_id: 2, chat: { id: 99 }, text: "x", reply_to_message: { message_id: 1 } } }, "42"),
    ).toBeNull();
  });

  it("maps a button press to the message that carries the buttons, with the button data as text", () => {
    const record = telegramRecord(
      {
        update_id: 11,
        callback_query: {
          id: "cb",
          from: { id: 7, username: "alice" },
          data: "approve",
          message: { message_id: 80, chat: { id: 42 } },
        },
      },
      "42",
    );
    expect(record).toEqual({ platform: "telegram", chat: "42", reply_to_message_id: "80", sender: "alice", sender_id: "7", text: "approve" });
  });

  it("polls getUpdates from the offset and returns the next offset after the last update", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url);
      return new Response(
        JSON.stringify({
          ok: true,
          result: [
            { update_id: 20, message: { message_id: 1, chat: { id: 42 }, text: "a", reply_to_message: { message_id: 77 }, from: { id: 1, username: "u" } } },
            { update_id: 21, message: { message_id: 2, chat: { id: 42 }, text: "b" } },
          ],
        }),
        { status: 200 },
      );
    });
    const result = await pollTelegram({ token: "123:abc", chatId: "42", offset: 20, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(urls[0]).toContain("/bot123:abc/getUpdates");
    expect(urls[0]).toContain("offset=20");
    expect(result.records).toHaveLength(1);
    expect(result.nextOffset).toBe(22);
  });
});

describe("discord records", () => {
  it("maps a message with a message reference", () => {
    expect(
      discordRecord(
        { id: "900", channel_id: "c1", content: "ok", author: { id: "u1", username: "bob" }, message_reference: { message_id: "700" } },
        "c1",
      ),
    ).toEqual({ platform: "discord", chat: "c1", reply_to_message_id: "700", sender: "bob", sender_id: "u1", text: "ok" });
    expect(discordRecord({ id: "901", channel_id: "c1", content: "no reply", author: { id: "u1", username: "bob" } }, "c1")).toBeNull();
  });

  it("polls messages after the last id and returns the newest id", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify([
          { id: "902", channel_id: "c1", content: "b", author: { id: "u1", username: "bob" }, message_reference: { message_id: "700" } },
          { id: "901", channel_id: "c1", content: "a", author: { id: "u1", username: "bob" } },
        ]),
        { status: 200 },
      ),
    );
    const result = await pollDiscord({ token: "bot-token", channelId: "c1", after: "899", fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(result.records.map((record) => record.text)).toEqual(["b"]);
    expect(result.lastId).toBe("902");
  });
});

describe("slack socket envelopes", () => {
  it("acknowledges the envelope and hands a thread reply with its thread root to the buffer", () => {
    const seen: unknown[] = [];
    const ack = handleSlackEnvelope(
      {
        envelope_id: "env-1",
        type: "events_api",
        payload: { event: { type: "message", text: "approved", user: "U1", channel: "C1", ts: "1700.2", thread_ts: "1700.1" } },
      },
      (record) => seen.push(record),
    );
    expect(ack).toBe(JSON.stringify({ envelope_id: "env-1" }));
    expect(seen).toEqual([
      { platform: "slack", chat: "C1", reply_to_message_id: "1700.1", sender: "U1", sender_id: "U1", text: "approved" },
    ]);
  });

  it("acknowledges an envelope it does not turn into a record", () => {
    const seen: unknown[] = [];
    const ack = handleSlackEnvelope({ envelope_id: "env-2", type: "hello" }, (record) => seen.push(record));
    expect(ack).toBe(JSON.stringify({ envelope_id: "env-2" }));
    expect(seen).toEqual([]);
  });
});
