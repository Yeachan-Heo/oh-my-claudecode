import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { catchUpInbox, listItems } from "../lark-inbox.js";

const TOKEN = "t-test";
const CHAT = "oc_group";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** Fake Lark chat history: two text messages, oldest first. */
function installHistory(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (!url.includes(`/open-apis/im/v1/messages?`)) return jsonResponse({ code: 0, msg: "ok", data: {} });
      return jsonResponse({
        code: 0,
        msg: "ok",
        data: {
          has_more: false,
          items: [
            {
              message_id: "om_old_1",
              msg_type: "text",
              create_time: "1000",
              chat_id: CHAT,
              sender: { id: "ou_owner", sender_type: "user" },
              body: { content: JSON.stringify({ text: "first" }) },
            },
            {
              message_id: "om_old_2",
              msg_type: "text",
              create_time: "2000",
              chat_id: CHAT,
              sender: { id: "ou_owner", sender_type: "user" },
              body: { content: JSON.stringify({ text: "second" }) },
            },
          ],
        },
      });
    }),
  );
}

describe("Lark inbox catch-up", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "omc-lark-catch-up-"));
    installHistory();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("without execute only previews the page and writes nothing", async () => {
    const result = await catchUpInbox({
      stateDir,
      route: "project",
      chatId: CHAT,
      domain: "lark",
      token: TOKEN,
      startTimeSec: 0,
      execute: false,
    });

    expect(result).toEqual({
      route: "project",
      execute: false,
      pageSize: 2,
      newMessageIds: ["om_old_1", "om_old_2"],
      captured: 0,
      cursorMs: 2000,
    });
    expect(existsSync(join(stateDir, "lark"))).toBe(false);
  });

  it("with execute writes the page and a second run adds no message id", async () => {
    const first = await catchUpInbox({
      stateDir,
      route: "project",
      chatId: CHAT,
      domain: "lark",
      token: TOKEN,
      startTimeSec: 0,
      execute: true,
    });
    const second = await catchUpInbox({
      stateDir,
      route: "project",
      chatId: CHAT,
      domain: "lark",
      token: TOKEN,
      startTimeSec: 0,
      execute: true,
    });

    expect(first.captured).toBe(2);
    expect(second.captured).toBe(0);
    expect(second.newMessageIds).toEqual([]);
    expect(listItems(stateDir, "project").map((item) => item.messageId)).toEqual(["om_old_1", "om_old_2"]);
    expect(listItems(stateDir, "project")[1].text).toBe("second");
  });
});
