import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { listItems } from "../lark-inbox.js";
import { replyDocCommentVerified, replyDocItem, syncDocComments } from "../lark-doc-comments.js";

const TOKEN = "t-test";
const DOC = "doccnTest1";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function comment(commentId: string, replyId: string, userId: string, text: string) {
  return {
    comment_id: commentId,
    reply_list: {
      replies: [
        {
          reply_id: replyId,
          user_id: userId,
          create_time: "1700000000",
          content: { elements: [{ type: "text_run", text_run: { text } }] },
        },
      ],
    },
  };
}

/** Fake document API: two comments, one from the owner and one from someone outside the list. */
function installComments(options: { replyVisible: boolean } = { replyVisible: true }): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes("/comments/c-1/replies")) {
        return jsonResponse({ code: 0, msg: "ok", data: { reply_id: "rp-9" } });
      }
      if (url.includes(`/open-apis/drive/v1/files/${DOC}/comments?`)) {
        const items = [comment("c-1", "rp-1", "ou_owner", "check the table"), comment("c-2", "rp-2", "ou_stranger", "spam")];
        if (options.replyVisible) {
          items[0].reply_list.replies.push({
            reply_id: "rp-9",
            user_id: "cli_assistant",
            create_time: "1700000100",
            content: { elements: [{ type: "text_run", text_run: { text: "done" } }] },
          });
        }
        return jsonResponse({ code: 0, msg: "ok", data: { has_more: false, items } });
      }
      return jsonResponse({ code: 0, msg: "ok", data: {} });
    }),
  );
}

describe("Lark document comments", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(homedir(), "omc-lark-doc-"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("writes one doc_comment event for the reply of the authorized author only, and not twice", async () => {
    installComments();
    const args = {
      stateDir,
      route: "docs",
      domain: "lark" as const,
      token: TOKEN,
      fileToken: DOC,
      fileType: "docx",
      authorizedOpenIds: ["ou_owner"],
    };

    expect(await syncDocComments(args)).toBe(1);
    expect(await syncDocComments(args)).toBe(0);

    const items = listItems(stateDir, "docs");
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual(
      expect.objectContaining({ kind: "doc_comment", messageId: "doc-rp-1", senderId: "ou_owner", text: "check the table" }),
    );
  });

  it("reports a comment reply verified only when it reads back", async () => {
    installComments({ replyVisible: true });
    const verified = await replyDocCommentVerified({
      domain: "lark",
      token: TOKEN,
      fileToken: DOC,
      fileType: "docx",
      commentId: "c-1",
      text: "done",
    });
    expect(verified).toEqual({ replyId: "rp-9", verified: true });

    installComments({ replyVisible: false });
    const unverified = await replyDocCommentVerified({
      domain: "lark",
      token: TOKEN,
      fileToken: DOC,
      fileType: "docx",
      commentId: "c-1",
      text: "done",
    });
    expect(unverified.verified).toBe(false);
  });

  it("sends the reply again only when the earlier one is not on the comment, and acks it once it is", async () => {
    installComments({ replyVisible: false });
    const args = { stateDir, route: "docs", domain: "lark" as const, token: TOKEN, fileToken: DOC, fileType: "docx", authorizedOpenIds: ["ou_owner"] };
    await syncDocComments(args);
    const [item] = listItems(stateDir, "docs");
    const replyArgs = { stateDir, route: "docs", messageId: item.messageId, domain: "lark" as const, token: TOKEN, fileType: "docx", text: "done" };
    const replies = () =>
      vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url).includes("/comments/c-1/replies") && init?.method === "POST").length;

    await expect(replyDocItem(replyArgs)).rejects.toThrow("did not read back");
    expect(listItems(stateDir, "docs")[0].state).toBe("replied");
    expect(replies()).toBe(1);

    // The retry finds the reply on the comment: the item is acked and nothing is sent again
    installComments({ replyVisible: true });
    expect((await replyDocItem(replyArgs)).state).toBe("acked");
    expect(replies()).toBe(0);
  });

  it("replies to the comment id that inbox list shows, and acks the item once the reply reads back", async () => {
    installComments({ replyVisible: true });
    const args = { stateDir, route: "docs", domain: "lark" as const, token: TOKEN, fileToken: DOC, fileType: "docx", authorizedOpenIds: ["ou_owner"] };
    await syncDocComments(args);

    const [item] = listItems(stateDir, "docs");
    expect(item.commentId).toBe("c-1");

    const done = await replyDocItem({ stateDir, route: "docs", messageId: item.messageId, domain: "lark", token: TOKEN, fileType: "docx", text: "done" });
    expect(done.state).toBe("acked");
    expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url).includes("/comments/c-1/replies") && init?.method === "POST")).toBe(true);
  });

  it("reads the replies past the first page of a long comment thread", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes("/comments/c-1/replies?")) {
          return jsonResponse({
            code: 0,
            msg: "ok",
            data: { has_more: false, items: [{ reply_id: "rp-2", user_id: "ou_owner", create_time: "1700000200", content: { elements: [{ type: "text_run", text_run: { text: "late reply" } }] } }] },
          });
        }
        return jsonResponse({
          code: 0,
          msg: "ok",
          data: {
            has_more: false,
            items: [{ comment_id: "c-1", has_more: true, page_token: "rp-page-2", reply_list: { replies: [{ reply_id: "rp-1", user_id: "ou_owner", create_time: "1700000000", content: { elements: [{ type: "text_run", text_run: { text: "first" } }] } }] } }],
          },
        });
      }),
    );

    const captured = await syncDocComments({ stateDir, route: "docs", domain: "lark", token: TOKEN, fileToken: DOC, fileType: "docx", authorizedOpenIds: ["ou_owner"] });

    expect(captured).toBe(2);
    expect(listItems(stateDir, "docs").map((item) => item.messageId)).toEqual(["doc-rp-1", "doc-rp-2"]);
  });
});
