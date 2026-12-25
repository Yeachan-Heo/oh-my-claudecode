import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ackItem, captureItem, markProcessing, reactProcessing, readItem, replyItem, replyUuid } from "../lark-inbox.js";

const EVENT = {
  kind: "message" as const,
  messageId: "om_in_1",
  route: "project",
  chatId: "oc_group",
  senderId: "ou_owner",
  text: "please check",
  createTimeMs: 1000,
};

const TOKEN = "t-test";

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** Fake Lark API: the reply gets an id, and its readback finds the reply only when `readbackOk` is set. */
function installLark(readbackOk: boolean): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith("/reply")) return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_reply_1" } });
      if (url.endsWith("/reactions")) return jsonResponse({ code: 0, msg: "ok", data: { reaction_id: "r-1" } });
      if (url.endsWith("/messages/om_reply_1")) {
        const items = readbackOk ? [{ message_id: "om_reply_1", msg_type: "text", sender: { id: "cli_assistant" } }] : [];
        return jsonResponse({ code: 0, msg: "ok", data: { items } });
      }
      return jsonResponse({ code: 0, msg: "ok", data: {} });
    }),
  );
  return calls;
}

describe("Lark inbox", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "omc-lark-inbox-"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("writes an event once, owner-only, under its route folder", () => {
    expect(captureItem(stateDir, EVENT)).toBe(true);
    expect(captureItem(stateDir, EVENT)).toBe(false);

    const path = join(stateDir, "lark", "inbox", "project", "om_in_1.json");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readItem(stateDir, "project", "om_in_1")?.state).toBe("captured");
  });

  it("refuses a route or message id that could leave the inbox folder", () => {
    expect(() => captureItem(stateDir, { ...EVENT, route: "../escape" })).toThrow();
    expect(() => captureItem(stateDir, { ...EVENT, messageId: "../escape" })).toThrow();
  });

  it("keeps an event without a sent reply out of ACK", async () => {
    installLark(true);
    captureItem(stateDir, EVENT);
    await expect(ackItem({ stateDir, route: "project", messageId: "om_in_1", domain: "lark", token: TOKEN })).rejects.toThrow(
      /ACK needs a sent reply/,
    );

    markProcessing(stateDir, "project", "om_in_1");
    await expect(ackItem({ stateDir, route: "project", messageId: "om_in_1", domain: "lark", token: TOKEN })).rejects.toThrow(
      /ACK needs a sent reply/,
    );
    expect(readItem(stateDir, "project", "om_in_1")?.state).toBe("processing");
  });

  it("puts a reaction on a processing message", async () => {
    const calls = installLark(true);
    captureItem(stateDir, EVENT);
    markProcessing(stateDir, "project", "om_in_1");
    await reactProcessing({ domain: "lark", messageId: "om_in_1", token: TOKEN });

    expect(calls).toEqual([
      expect.objectContaining({
        method: "POST",
        url: expect.stringMatching(/\/messages\/om_in_1\/reactions$/),
        body: { reaction_type: { emoji_type: "Typing" } },
      }),
    ]);
  });

  it("moves a reply to acked when the reply reads back", async () => {
    const calls = installLark(true);
    captureItem(stateDir, EVENT);
    markProcessing(stateDir, "project", "om_in_1");
    const item = await replyItem({ stateDir, route: "project", messageId: "om_in_1", domain: "lark", token: TOKEN, text: "done" });

    expect(item.state).toBe("acked");
    expect(item.replyMessageId).toBe("om_reply_1");
    expect(calls[0]).toEqual(
      expect.objectContaining({
        method: "POST",
        url: expect.stringMatching(/\/messages\/om_in_1\/reply$/),
        body: { msg_type: "text", content: JSON.stringify({ text: "done" }), uuid: replyUuid("om_in_1") },
      }),
    );
  });

  it("keeps a reply that does not read back as replied, and acks it once the readback succeeds", async () => {
    installLark(false);
    captureItem(stateDir, EVENT);
    markProcessing(stateDir, "project", "om_in_1");
    const item = await replyItem({ stateDir, route: "project", messageId: "om_in_1", domain: "lark", token: TOKEN, text: "done" });
    expect(item.state).toBe("replied");

    await expect(ackItem({ stateDir, route: "project", messageId: "om_in_1", domain: "lark", token: TOKEN })).rejects.toThrow(
      /did not read back/,
    );

    installLark(true);
    const acked = await ackItem({ stateDir, route: "project", messageId: "om_in_1", domain: "lark", token: TOKEN });
    expect(acked.state).toBe("acked");
  });
});
