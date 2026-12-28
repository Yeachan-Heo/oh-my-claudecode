import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { ackItem, captureItem, catchUpInbox, listItems, markProcessing, replyItem } from "../lark-inbox.js";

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
    stateDir = mkdtempSync(join(homedir(), "omc-lark-catch-up-"));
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
    expect(listItems(stateDir, "project")[0].state).toBe("captured");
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

  it("reports a null cursor when no message of the page has a usable create time", async () => {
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
    expect(listItems(stateDir, "project")).toHaveLength(1);
  });
});

describe("Lark inbox catch-up, reply and ack", () => {
  it("takes a caught-up message through reply and ack, sending the reply once under a stable key", async () => {
    const stateDir = mkdtempSync(join(homedir(), "omc-lark-chain-"));
    try {
      const posted: Array<{ url: string; body: { uuid?: string } }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init?: RequestInit) => {
          const url = String(input);
          if (init?.method === "POST") {
            posted.push({ url, body: JSON.parse(String(init.body)) as { uuid?: string } });
            return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_reply_1" } });
          }
          if (url.includes("/open-apis/im/v1/messages?")) {
            return jsonResponse({
              code: 0,
              msg: "ok",
              data: {
                has_more: false,
                items: [{ message_id: "om_owner_1", msg_type: "text", create_time: "1000", chat_id: CHAT, sender: { id: "ou_owner", sender_type: "user" }, body: { content: JSON.stringify({ text: "please check" }) } }],
              },
            });
          }
          return jsonResponse({ code: 0, msg: "ok", data: { items: [{ message_id: "om_reply_1", mentions: [] }] } });
        }),
      );

      const caught = await catchUpInbox({ stateDir, route: "project", chatId: CHAT, domain: "lark", token: TOKEN, startTimeSec: 0, authorizedOpenIds: ["ou_owner"], execute: true });
      expect(caught.captured).toBe(1);
      expect(listItems(stateDir, "project")[0].state).toBe("captured");

      const replied = await replyItem({ stateDir, route: "project", messageId: "om_owner_1", domain: "lark", token: TOKEN, text: "done" });
      expect(replied).toEqual(expect.objectContaining({ state: "acked", replyMessageId: "om_reply_1" }));
      expect((await ackItem({ stateDir, route: "project", messageId: "om_owner_1", domain: "lark", token: TOKEN })).state).toBe("acked");

      expect(posted).toHaveLength(1);
      expect(posted[0].url).toContain("/open-apis/im/v1/messages/om_owner_1/reply");
      expect(posted[0].body.uuid).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      vi.unstubAllGlobals();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("reads the next page when the first page holds only bot and outsider messages", async () => {
    const stateDir = mkdtempSync(join(homedir(), "omc-lark-pages-"));
    try {
      const pageTokens: Array<string | null> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = new URL(String(input));
          pageTokens.push(url.searchParams.get("page_token"));
          if (pageTokens.length === 1) {
            return jsonResponse({
              code: 0,
              msg: "ok",
              data: {
                has_more: true,
                page_token: "page-2",
                items: [
                  { message_id: "om_bot", msg_type: "text", create_time: "1000", chat_id: CHAT, sender: { id: "cli_assistant", sender_type: "app" }, body: { content: JSON.stringify({ text: "notice" }) } },
                  { message_id: "om_outsider", msg_type: "text", create_time: "1100", chat_id: CHAT, sender: { id: "ou_outsider", sender_type: "user" }, body: { content: JSON.stringify({ text: "hi" }) } },
                ],
              },
            });
          }
          return jsonResponse({
            code: 0,
            msg: "ok",
            data: {
              has_more: false,
              items: [{ message_id: "om_owner_2", msg_type: "text", create_time: "1200", chat_id: CHAT, sender: { id: "ou_owner", sender_type: "user" }, body: { content: JSON.stringify({ text: "late" }) } }],
            },
          });
        }),
      );

      const result = await catchUpInbox({ stateDir, route: "project", chatId: CHAT, domain: "lark", token: TOKEN, startTimeSec: 0, authorizedOpenIds: ["ou_owner"], execute: true });

      expect(pageTokens).toEqual([null, "page-2"]);
      expect(result).toEqual(expect.objectContaining({ captured: 1, cursorMs: 1200, hasMore: false }));
      expect(listItems(stateDir, "project").map((item) => item.messageId)).toEqual(["om_owner_2"]);
    } finally {
      vi.unstubAllGlobals();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("Lark inbox item kinds", () => {
  it("refuses to reply to a doc comment item as if it were an IM message", async () => {
    const stateDir = mkdtempSync(join(homedir(), "omc-lark-kind-"));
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
