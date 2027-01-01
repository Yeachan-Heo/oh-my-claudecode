/**
 * Telegram button presses: each press from the configured chat is answered with its callback id, so the button stops
 * waiting. A press from another chat is not answered, and a failed answer does not drop the press.
 */
import { describe, expect, it, vi } from "vitest";
import { pollTelegram } from "../sources.js";

const pressFrom = (updateId: number, callbackId: string, chatId: number) => ({
  update_id: updateId,
  callback_query: {
    id: callbackId,
    from: { id: 7, username: "alice" },
    data: "approve",
    message: { message_id: 80, chat: { id: chatId } },
  },
});

/** A fake Telegram: getUpdates returns the updates; each answerCallbackQuery is recorded, and throws when answerFails is set. */
function fakeTelegram(updates: unknown[], answerFails = false) {
  const answers: Array<{ url: string; body: unknown }> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    if (url.includes("/getUpdates")) return new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 });
    if (url.includes("/answerCallbackQuery")) {
      answers.push({ url, body: JSON.parse(String(init.body)) });
      if (answerFails) throw new Error("network down");
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }
    throw new Error(`unexpected request ${url}`);
  });
  return { answers, fetchImpl: fetchImpl as unknown as typeof fetch };
}

describe("telegram button presses are answered", () => {
  it("answers each press from the configured chat, and no press from another chat", async () => {
    const { answers, fetchImpl } = fakeTelegram([pressFrom(1, "cb-1", 42), pressFrom(2, "cb-2", 99)]);
    const result = await pollTelegram({ token: "123:abc", chatId: "42", offset: 0, fetchImpl });
    expect(answers).toEqual([{ url: expect.stringContaining("/bot123:abc/answerCallbackQuery"), body: { callback_query_id: "cb-1" } }]);
    expect(result.records).toHaveLength(1);
    expect(result.nextOffset).toBe(3);
  });

  it("keeps the press and the offset when the answer fails", async () => {
    const { answers, fetchImpl } = fakeTelegram([pressFrom(1, "cb-1", 42)], true);
    const result = await pollTelegram({ token: "123:abc", chatId: "42", offset: 0, fetchImpl });
    expect(answers).toHaveLength(1);
    expect(result.records).toEqual([
      { platform: "telegram", chat: "42", reply_to_message_id: "80", sender: "alice", sender_id: "7", text: "approve" },
    ]);
    expect(result.nextOffset).toBe(2);
  });
});
