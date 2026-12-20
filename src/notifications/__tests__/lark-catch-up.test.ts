import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { captureItem, catchUpInbox, listItems, markProcessing, replyItem } from "../lark-inbox.js";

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
      authorizedOpenIds: ["ou_owner"],
      execute: false,
    });

    expect(result).toEqual({
      route: "project",
      execute: false,
      pageSize: 2,
      newMessageIds: ["om_old_1", "om_old_2"],
      captured: 0,
      cursorMs: 2000,
      hasMore: false,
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
      authorizedOpenIds: ["ou_owner"],
      execute: true,
    });
    const second = await catchUpInbox({
      stateDir,
      route: "project",
      chatId: CHAT,
      domain: "lark",
      token: TOKEN,
      startTimeSec: 0,
      authorizedOpenIds: ["ou_owner"],
      execute: true,
    });

    expect(first.captured).toBe(2);
    expect(second.captured).toBe(0);
    expect(second.newMessageIds).toEqual([]);
    expect(listItems(stateDir, "project").map((item) => item.messageId)).toEqual(["om_old_1", "om_old_2"]);
    expect(listItems(stateDir, "project")[1].text).toBe("second");
    expect(JSON.parse(readFileSync(join(stateDir, "lark", "inbox", "project.cursor.json"), "utf8"))).toEqual({ lastCreateTimeMs: 2000 });
  });

  it("reports that more pages remain when Lark says the page is not the last", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          code: 0,
          msg: "ok",
          data: {
            has_more: true,
            page_token: "next",
            items: [{ message_id: "om_old_1", msg_type: "text", create_time: "1000", chat_id: CHAT, sender: { id: "ou_owner", sender_type: "user" }, body: { content: JSON.stringify({ text: "first" }) } }],
          },
        }),
      ),
    );

    const result = await catchUpInbox({ stateDir, route: "project", chatId: CHAT, domain: "lark", token: TOKEN, startTimeSec: 0, authorizedOpenIds: ["ou_owner"], execute: false });

    expect(result.hasMore).toBe(true);
  });

  it("keeps the messages of unlisted senders and of the bot out of the inbox", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          code: 0,
          msg: "ok",
          data: {
            has_more: false,
            items: [
              { message_id: "om_owner", msg_type: "text", create_time: "1000", chat_id: CHAT, sender: { id: "ou_owner", sender_type: "user" }, body: { content: JSON.stringify({ text: "mine" }) } },
              { message_id: "om_outsider", msg_type: "text", create_time: "1100", chat_id: CHAT, sender: { id: "ou_outsider", sender_type: "user" }, body: { content: JSON.stringify({ text: "theirs" }) } },
              { message_id: "om_bot", msg_type: "text", create_time: "1200", chat_id: CHAT, sender: { id: "cli_assistant", sender_type: "app" }, body: { content: JSON.stringify({ text: "our reply" }) } },
            ],
          },
        }),
      ),
    );

    const result = await catchUpInbox({ stateDir, route: "project", chatId: CHAT, domain: "lark", token: TOKEN, startTimeSec: 0, authorizedOpenIds: ["ou_owner"], execute: true });

    expect(result.captured).toBe(1);
    expect(listItems(stateDir, "project").map((item) => item.messageId)).toEqual(["om_owner"]);
  });

  it("writes no route cursor when no message of the page has a usable create time", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          code: 0,
          msg: "ok",
          data: {
            has_more: false,
            items: [{ message_id: "om_no_time", msg_type: "text", chat_id: CHAT, sender: { id: "ou_owner", sender_type: "user" }, body: { content: JSON.stringify({ text: "no time" }) } }],
          },
        }),
      ),
    );

    const result = await catchUpInbox({ stateDir, route: "project", chatId: CHAT, domain: "lark", token: TOKEN, startTimeSec: 0, authorizedOpenIds: ["ou_owner"], execute: true });

    expect(result.cursorMs).toBeNull();
    expect(existsSync(join(stateDir, "lark", "inbox", "project.cursor.json"))).toBe(false);
  });
});

describe("Lark inbox item kinds", () => {
  it("refuses to reply to a doc comment item as if it were an IM message", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "omc-lark-kind-"));
    try {
      captureItem(stateDir, { kind: "doc_comment", messageId: "doc-r1", route: "docs", chatId: "doccn1", senderId: "ou_owner", text: "please check", createTimeMs: 1000 });
      markProcessing(stateDir, "docs", "doc-r1");
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_reply" } })));

      await expect(replyItem({ stateDir, route: "docs", messageId: "doc-r1", domain: "lark", token: TOKEN, text: "done" })).rejects.toThrow(/doc_comment/);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
