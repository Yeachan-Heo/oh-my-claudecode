import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

import { sendTelegram, replyMessageIds } from "../dispatcher.js";
import { buildReplyInjectionSteps, composeInboundText } from "../reply-listener.js";
import { INBOUND_MAX_FILES, renderInboundParts, type InboundFile } from "../inbound-media.js";

/** 50 lines of 98 characters: about 5000 characters, which Telegram sends as two messages. */
const longText = Array.from({ length: 50 }, (_, index) => `${String(index).padStart(2, "0")}${"x".repeat(97)}`).join("\n");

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
        transcribe: async () => "",
      });

      expect(parts).toHaveLength(INBOUND_MAX_FILES + 1);
      expect(parts[parts.length - 1]).toBe("[attachment: skipped 2]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
