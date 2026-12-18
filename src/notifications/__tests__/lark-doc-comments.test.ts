import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { listItems } from "../lark-inbox.js";
import { replyDocCommentVerified, syncDocComments } from "../lark-doc-comments.js";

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
    stateDir = mkdtempSync(join(tmpdir(), "omc-lark-doc-"));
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
});
