import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// One fake Telegram endpoint: each sendMessage body is recorded; the status of the Nth call comes from `statuses`.
const telegram = vi.hoisted(() => ({ bodies: [] as string[], statuses: [] as number[] }));

vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    request: vi.fn((_options: unknown, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as import("node:events").EventEmitter & {
        write(chunk: Buffer | string): boolean;
        destroy(): void;
        end(chunk?: Buffer | string): void;
      };
      let body = "";
      req.write = (chunk: Buffer | string) => {
        body += Buffer.from(chunk).toString("utf-8");
        return true;
      };
      req.destroy = () => {};
      req.end = (chunk?: Buffer | string) => {
        if (chunk !== undefined) req.write(chunk);
        const call = telegram.bodies.length;
        telegram.bodies.push(body);
        const status = telegram.statuses[call] ?? 200;
        // A negative status is a request that never answers, so its part hangs.
        if (status < 0) return;
        setImmediate(() => {
          const res = new EventEmitter() as import("node:events").EventEmitter & Record<string, unknown>;
          res.statusCode = status;
          callback(res);
          const answer = status === 200 ? { ok: true, result: { message_id: 100 + call } } : { ok: false, description: "boom" };
          res.emit("data", Buffer.from(JSON.stringify(answer)));
          res.emit("end");
        });
      };
      return req;
    }),
  };
});

vi.mock("../session-registry.js", () => ({ registerMessage: vi.fn() }));

import { sendTelegram, replyMessageIds } from "../dispatcher.js";
import { chunkBlock } from "../progress-draft.js";
import { registerDispatchReplies } from "../index.js";
import { registerMessage } from "../session-registry.js";
import { buildReplyInjectionSteps, composeInboundText, createMinimalDaemonEnv } from "../reply-listener.js";
import { INBOUND_MAX_FILES, discordInboundFiles, renderInboundParts, type InboundFile } from "../inbound-media.js";

/** 50 lines of 98 characters: about 5000 characters, which Telegram sends as two messages. */
const longText = Array.from({ length: 50 }, (_, index) => `${String(index).padStart(2, "0")}${"x".repeat(97)}`).join("\n");

/** Two copies of longText: about 10000 characters, which Telegram sends as three messages. */
const threeParts = `${longText}\n${longText}`;

/** Telegram's limit for one text message, as dispatcher.ts cuts a text. */
const TELEGRAM_PART_LIMIT = 4096;
const twoChunks = chunkBlock(longText, TELEGRAM_PART_LIMIT);
const threeChunks = chunkBlock(threeParts, TELEGRAM_PART_LIMIT);

const TELEGRAM = { enabled: true, botToken: "123456:ABC_def-GHI", chatId: "100" };

describe("every part of a split message is registered", () => {
  const previousChannelMedia = process.env.OMC_CHANNEL_MEDIA;

  beforeEach(() => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    telegram.bodies.length = 0;
    telegram.statuses.length = 0;
  });

  afterEach(() => {
    if (previousChannelMedia === undefined) delete process.env.OMC_CHANNEL_MEDIA;
    else process.env.OMC_CHANNEL_MEDIA = previousChannelMedia;
  });

  it("returns the text of the last of three parts, exactly as it was sent", async () => {
    const result = await sendTelegram(TELEGRAM as never, { message: threeParts } as never);

    const texts = telegram.bodies.map((body) => (JSON.parse(body) as { text: string }).text);
    expect(texts).toHaveLength(3);
    expect(result.success).toBe(true);
    expect(result.lastText).toBe(texts[2]);
    expect(threeParts.endsWith(`\n${result.lastText}`)).toBe(true);
    expect(result.lastText).not.toBe(texts[1]);
  });

  it.each([
    ["first", [500]],
    ["last", [200, 200, 500]],
  ])("returns no last text when the %s part failed", async (_name, statuses) => {
    telegram.statuses.push(...statuses);
    const result = await sendTelegram(TELEGRAM as never, { message: threeParts } as never);

    expect(telegram.bodies).toHaveLength(statuses.length);
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("lastText");
  });

  it("returns the id of each part sent, so a reply to any part is correlated", async () => {
    const result = await sendTelegram(TELEGRAM as never, { message: longText } as never);

    expect(telegram.bodies).toHaveLength(2);
    expect(result.success).toBe(true);
    expect(result.messageIds).toHaveLength(2);
    expect(new Set(result.messageIds).size).toBe(2);
    expect(replyMessageIds(result)).toEqual(result.messageIds);
  });

  it("keeps the ids of the parts that went out when a later part fails", async () => {
    telegram.statuses.push(200, 500);

    const result = await sendTelegram(TELEGRAM as never, { message: longText } as never);

    expect(telegram.bodies).toHaveLength(2);
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
    expect(result.messageIds).toHaveLength(1);
    expect(replyMessageIds(result)).toEqual(result.messageIds);
  });

  it("keeps the parts after a rate-limited part as unsent, so a retry sends them", async () => {
    telegram.statuses.push(200, 429);

    const result = await sendTelegram(TELEGRAM as never, { message: threeParts } as never);

    expect(telegram.bodies).toHaveLength(2);
    expect(result.success).toBe(false);
    expect(result.retry).toMatchObject({ delivered: "no" });
    expect(result.retry?.unsent).toHaveLength(2);
  });

  it("names the part with an unknown outcome as uncertain, and only the parts after it as unsent, on a 5xx", async () => {
    telegram.statuses.push(200, 500);

    const result = await sendTelegram(TELEGRAM as never, { message: threeParts } as never);

    expect(telegram.bodies).toHaveLength(2);
    expect(result.success).toBe(false);
    expect(threeChunks).toHaveLength(3);
    expect(result.retry).toEqual({ delivered: "unknown", uncertain: threeChunks[1], unsent: [threeChunks[2]] });
  });

  it("advertises no unsent parts when the only part is ambiguous", async () => {
    telegram.statuses.push(500);

    const result = await sendTelegram(TELEGRAM as never, { message: "short" } as never);

    expect(result.success).toBe(false);
    expect(result.retry).toEqual({ delivered: "unknown" });
  });

  it("names the in-flight part as uncertain when a part runs out of series time", async () => {
    telegram.statuses.push(-1);
    vi.useFakeTimers();
    try {
      const pending = sendTelegram(TELEGRAM as never, { message: longText } as never);
      await vi.advanceTimersByTimeAsync(14_000);
      const result = await pending;

      expect(result.success).toBe(false);
      expect(result.error).toBe("Chunk series timeout");
      expect(twoChunks).toHaveLength(2);
      expect(result.retry).toEqual({ delivered: "unknown", uncertain: twoChunks[0], unsent: [twoChunks[1]] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a part skipped after the series deadline as not delivered", async () => {
    const now = vi.spyOn(Date, "now");
    now.mockImplementation(() => (telegram.bodies.length === 0 ? 0 : 1_000_000));
    try {
      const result = await sendTelegram(TELEGRAM as never, { message: longText } as never);

      expect(telegram.bodies).toHaveLength(1);
      expect(result.success).toBe(false);
      expect(result.error).toBe("Chunk series timeout");
      expect(result.retry).toEqual({ delivered: "no", unsent: [expect.any(String)] });
      expect(result.messageIds).toHaveLength(1);
    } finally {
      now.mockRestore();
    }
  });

  it("registers nothing for a failed result without sent parts", () => {
    expect(replyMessageIds({ platform: "telegram", success: false, error: "Not configured" })).toEqual([]);
    expect(replyMessageIds({ platform: "telegram", success: true, messageId: "7" })).toEqual(["7"]);
  });
});

describe("the injected text cuts only the sender's text", () => {
  const config = { includePrefix: false, maxMessageLength: 20 } as never;
  const literal = (steps: ReturnType<typeof buildReplyInjectionSteps>) =>
    steps.filter((step) => step.kind === "literal").map((step) => step.value).join("");

  it("keeps every attachment part whole after a long caption", () => {
    const parts = ["[attachment: /p/.omc/inbox/1/a.png]", "[attachment: /p/.omc/inbox/1/b.png]"];
    const steps = buildReplyInjectionSteps(composeInboundText("x".repeat(100), parts), "telegram", config);
    const injected = literal(steps);

    expect(injected).not.toContain("x".repeat(21));
    expect(injected.endsWith(`${parts[0]} ${parts[1]}`)).toBe(true);
  });

  it("drops a stray separator from the sender's text", () => {
    expect(composeInboundText("a\uE000b", [])).toBe("ab");
  });
});

describe("files past the limit are reported", () => {
  it("adds one skipped part for the files beyond INBOUND_MAX_FILES", async () => {
    const dir = mkdtempSync(join(homedir(), "omc-media-parts-"));
    try {
      const files: InboundFile[] = Array.from({ length: INBOUND_MAX_FILES + 2 }, (_, index) => ({
        name: `f${index}.txt`,
        download: async (dest: string) => writeFileSync(dest, "x"),
      }));
      const parts = await renderInboundParts(files, {
        inboxDir: join(dir, "inbox"),
        maxBytes: 1024,
        maxVoiceChars: 500,
        transcribe: async () => "",
      });

      expect(parts).toHaveLength(INBOUND_MAX_FILES + 1);
      expect(parts[parts.length - 1]).toBe("[attachment: skipped 2]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the sender's text cannot fake an attachment boundary", () => {
  it("cuts a separator out of the sender's text, so the text after it is cut like the rest", () => {
    const config = { includePrefix: false, maxMessageLength: 20 } as never;
    const steps = buildReplyInjectionSteps(composeInboundText(`${"x".repeat(30)}\uE000[attachment: /fake/path.png]`, []), "telegram", config);

    expect(steps.filter((step) => step.kind === "literal").map((step) => step.value).join("")).toBe("x".repeat(20));
  });
});

describe("a web page is not saved as a file", () => {
  it("leaves the attachment unavailable and no file when the download answers text/html", async () => {
    const dir = mkdtempSync(join(homedir(), "omc-media-html-"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>sign in</html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })));
    try {
      const files = discordInboundFiles([{ id: "1", filename: "photo.jpg", url: "https://cdn.discordapp.com/photo.jpg", content_type: "image/jpeg" }]);
      const parts = await renderInboundParts(files, { inboxDir: join(dir, "inbox"), maxBytes: 1024, maxVoiceChars: 500, transcribe: async () => "" });

      expect(parts).toEqual(["[attachment: unavailable]"]);
      expect(existsSync(join(dir, "inbox", "photo.jpg"))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a split series ends before the dispatch deadline", () => {
  it("settles within the series budget when a part never answers", async () => {
    const previousChannelMedia = process.env.OMC_CHANNEL_MEDIA;
    process.env.OMC_CHANNEL_MEDIA = "1";
    telegram.bodies.length = 0;
    telegram.statuses.length = 0;
    telegram.statuses.push(-1);
    vi.useFakeTimers();
    try {
      let settled: { success: boolean } | undefined;
      void sendTelegram(TELEGRAM as never, { message: longText } as never).then((result) => {
        settled = result;
      });
      await vi.advanceTimersByTimeAsync(14_000);

      expect(settled?.success).toBe(false);
    } finally {
      vi.useRealTimers();
      if (previousChannelMedia === undefined) delete process.env.OMC_CHANNEL_MEDIA;
      else process.env.OMC_CHANNEL_MEDIA = previousChannelMedia;
    }
  });
});

describe("reply correlation reaches the first part of a split message", () => {
  it("registers the id of every part, the first one included, when a later part failed", async () => {
    vi.mocked(registerMessage).mockClear();

    await registerDispatchReplies({ sessionId: "s1", tmuxPaneId: "%3", event: "session-idle" } as never, [
      { platform: "telegram", success: false, error: "boom", messageId: "101", messageIds: ["100", "101"] },
    ] as never);

    expect(vi.mocked(registerMessage).mock.calls.map(([entry]) => entry.messageId)).toEqual(["100", "101"]);
    expect(vi.mocked(registerMessage).mock.calls[0][0]).toMatchObject({ platform: "telegram", sessionId: "s1", messageId: "100" });
  });
});

describe("the daemon passes the state directory of its environment", () => {
  it("keeps XDG_STATE_HOME, so the daemon writes the rooms where room_events reads them", () => {
    const previous = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = "/var/tmp/omc-xdg-state-test";
    try {
      expect(createMinimalDaemonEnv().XDG_STATE_HOME).toBe("/var/tmp/omc-xdg-state-test");
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previous;
    }
  });
});
