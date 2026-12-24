import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, truncateSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NotificationConfig } from "../types.js";
import type { HttpRequest, HttpResponse } from "../channel-transports.js";

// The project root that resolveToolFile and verifyPath check file paths against.
const project = vi.hoisted(() => ({ root: "" }));

vi.mock("../../lib/worktree-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/worktree-paths.js")>()),
  validateWorkingDirectory: () => project.root,
}));

// One fake Telegram endpoint for the upload path, which sends over https.
const https = vi.hoisted(() => ({
  requests: [] as Array<{ path: unknown; body: Buffer }>,
}));

vi.mock("https", async () => {
  const { EventEmitter } = await import("events");
  return {
    request: vi.fn((options: Record<string, unknown>, callback: (res: unknown) => void) => {
      const record = { path: options.path, body: Buffer.alloc(0) };
      https.requests.push(record);
      const req = new EventEmitter() as import("events").EventEmitter & {
        write(chunk: Buffer | string): boolean;
        destroy(): void;
        setTimeout(ms: number): unknown;
        end(chunk?: Buffer | string): void;
      };
      req.write = (chunk: Buffer | string) => {
        record.body = Buffer.concat([record.body, Buffer.from(chunk)]);
        return true;
      };
      req.destroy = () => {};
      // ClientRequest has setTimeout; the upload sets the response wait after the file is sent.
      req.setTimeout = () => req;
      req.end = (chunk?: Buffer | string) => {
        if (chunk !== undefined) req.write(chunk);
        setImmediate(() => {
          const res = new EventEmitter() as import("events").EventEmitter & Record<string, unknown>;
          res.statusCode = 200;
          callback(res);
          res.emit("data", Buffer.from(JSON.stringify({ ok: true, result: { message_id: 77 } })));
          res.emit("end");
        });
      };
      return req;
    }),
  };
});

import { rememberEmittedChat, runChannelAction, type ChannelActionRequest } from "../channel-actions.js";
import { registerPlatform } from "../platforms/registry.js";
import { messageChannelTool } from "../../mcp/channel-message-tool.js";

const TELEGRAM_TOKEN = "123456:ABC";

const config: NotificationConfig = {
  enabled: true,
  telegram: { enabled: true, botToken: TELEGRAM_TOKEN, chatId: "123" },
  "discord-bot": { enabled: true, botToken: "dtoken", channelId: "C1" },
  "slack-bot": { enabled: true, botToken: "xoxb-1", channelId: "S1" },
};

// Every call through the injected HTTP client is recorded. The reply carries the fields every platform reads.
let calls: HttpRequest[] = [];
let reply: (request: HttpRequest) => HttpResponse;
const defaultReply = (): HttpResponse => ({
  status: 200,
  body: JSON.stringify({
    ok: true,
    result: { message_id: 55 },
    id: "9",
    ts: "1700.1",
    upload_url: "https://files.slack.test/u1",
    file_id: "F1",
  }),
});

const http = async (request: HttpRequest): Promise<HttpResponse> => {
  calls.push(request);
  return reply(request);
};

function act(request: ChannelActionRequest): Promise<string> {
  return runChannelAction(request, { config, http });
}

function jsonBody(index = 0): Record<string, unknown> {
  return JSON.parse(String(calls[index].body)) as Record<string, unknown>;
}

let dir: string;

beforeEach(() => {
  calls = [];
  reply = defaultReply;
  https.requests.length = 0;
  dir = mkdtempSync(join(tmpdir(), "channel-actions-"));
  project.root = dir;
  writeFileSync(join(dir, "notes.txt"), "hello file");
  writeFileSync(join(dir, ".env"), "SECRET=1");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("runChannelAction: send, react and the target check", () => {
  it("reacts to a Discord message with the emoji in the URL", async () => {
    const result = await act({ action: "react", channel: "discord-bot", target: "C1", messageId: "1001", emoji: "👍" });

    expect(result).toBe("reacted");
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("PUT");
    expect(calls[0].url).toBe("https://discord.com/api/v10/channels/C1/messages/1001/reactions/%F0%9F%91%8D/@me");
    expect(calls[0].headers.Authorization).toBe("Bot dtoken");
  });

  it("removes a Discord reaction with DELETE on the same path", async () => {
    await act({ action: "react", channel: "discord-bot", target: "C1", messageId: "1001", emoji: "👍", remove: true });

    expect(calls[0].method).toBe("DELETE");
    expect(calls[0].url).toBe("https://discord.com/api/v10/channels/C1/messages/1001/reactions/%F0%9F%91%8D/@me");
  });

  it("sends a Telegram message as a reply with reply_to_message_id", async () => {
    const result = await act({ action: "send", channel: "telegram", target: "123", message: "x", replyTo: "7" });

    expect(result).toBe("sent 55");
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`);
    expect(jsonBody()).toEqual({ chat_id: "123", text: "x", reply_to_message_id: 7 });
  });

  it("sends a Discord message as a reply with message_reference and no mentions", async () => {
    await act({ action: "send", channel: "discord-bot", target: "C1", message: "hi", replyTo: "m1" });

    expect(calls[0].url).toBe("https://discord.com/api/v10/channels/C1/messages");
    expect(jsonBody()).toEqual({
      content: "hi",
      allowed_mentions: { parse: [] },
      message_reference: { message_id: "m1" },
    });
  });

  it("escapes the text of a Slack message and returns its timestamp", async () => {
    const result = await act({ action: "send", channel: "slack-bot", target: "S1", message: "a < b" });

    expect(result).toBe("sent 1700.1");
    expect(calls[0].url).toBe("https://slack.com/api/chat.postMessage");
    expect(jsonBody()).toEqual({ channel: "S1", text: "a &lt; b" });
  });

  it("removes a Telegram reaction by sending an empty reaction list", async () => {
    await act({ action: "react", channel: "telegram", target: "123", messageId: "5", emoji: "👍", remove: true });

    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/setMessageReaction`);
    expect(jsonBody()).toEqual({ chat_id: "123", message_id: 5, reaction: [] });
  });

  it("refuses a target that is not the configured chat, without a network call", async () => {
    await expect(act({ action: "send", channel: "telegram", target: "999", message: "x" })).rejects.toThrow(
      /does not match/,
    );
    expect(calls).toHaveLength(0);
  });

  it("refuses a chat_id that the session did not emit, without a network call", async () => {
    await expect(
      act({ action: "send", channel: "email", chat_id: "nieznany", message: "x" }),
    ).rejects.toThrow(/not emitted/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a reply to an emitted chat when the channel has no reply path in this build", async () => {
    rememberEmittedChat("email", "42");

    await expect(act({ action: "send", channel: "email", chat_id: "42", message: "x" })).rejects.toThrow(
      /no reply path/,
    );
  });

  it("refuses a Discord messageId that is not digits, without a network call", async () => {
    await expect(
      act({ action: "react", channel: "discord-bot", target: "C1", messageId: "../../C2/messages/1", emoji: "x" }),
    ).rejects.toThrow(/digits only/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a send to a chat adapter that is not switched on, without a send", async () => {
    const send = vi.fn(async () => ({ platform: "fake-chat" as const, success: true }));
    registerPlatform({ id: "fake-chat", send });

    await expect(act({ action: "send", channel: "fake-chat", message: "x" })).rejects.toThrow(/fake-chat is not enabled/);
    expect(send).not.toHaveBeenCalled();
  });

  it("requires exactly one of chat_id and target", async () => {
    await expect(act({ action: "send", channel: "telegram", message: "x" })).rejects.toThrow(/exactly one/);
    await expect(
      act({ action: "send", channel: "telegram", chat_id: "1", target: "123", message: "x" }),
    ).rejects.toThrow(/exactly one/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a platform whose config block is disabled", async () => {
    const disabled: NotificationConfig = { enabled: true, telegram: { enabled: false, botToken: TELEGRAM_TOKEN, chatId: "123" } };

    await expect(
      runChannelAction({ action: "send", channel: "telegram", target: "123", message: "x" }, { config: disabled, http }),
    ).rejects.toThrow(/not configured/);
    expect(calls).toHaveLength(0);
  });

  it("redacts the bot token from an API error and reports the description", async () => {
    reply = () => ({ status: 400, body: JSON.stringify({ ok: false, description: "Bad Request: chat not found" }) });

    const error = await act({ action: "send", channel: "telegram", target: "123", message: "x" }).catch((e: Error) => e);

    expect((error as Error).message).toContain("chat not found");
    expect((error as Error).message).not.toContain(TELEGRAM_TOKEN);
  });

  it("refuses a Discord message over 2000 characters without a network call", async () => {
    await expect(
      act({ action: "send", channel: "discord-bot", target: "C1", message: "x".repeat(2001) }),
    ).rejects.toThrow(/2000/);
    expect(calls).toHaveLength(0);
  });

  it("sends through a registered chat adapter with its send method", async () => {
    const sent: string[] = [];
    registerPlatform({
      id: "fake-chat",
      send: async (payload) => {
        sent.push(payload.message);
        return { platform: "fake-chat", success: true, messageId: "a1" };
      },
    });
    process.env.OMC_FAKE_CHAT = "1";
    try {
      const result = await act({ action: "send", channel: "fake-chat", message: "hi" });

      expect(result).toBe("sent a1");
      expect(sent).toEqual(["hi"]);
      expect(calls).toHaveLength(0);
    } finally {
      delete process.env.OMC_FAKE_CHAT;
    }
  });

  it("refuses react on a chat adapter, which only supports send", async () => {
    await expect(
      act({ action: "react", channel: "fake-chat", messageId: "a1", emoji: "👍" }),
    ).rejects.toThrow(/supports only send/);
  });
});

describe("runChannelAction: upload-file", () => {
  it("sends a Telegram file with sendDocument and the message as caption", async () => {
    const result = await act({
      action: "upload-file",
      channel: "telegram",
      target: "123",
      media: join(dir, "notes.txt"),
      message: "caption",
    });

    expect(result).toBe("uploaded notes.txt");
    expect(https.requests).toHaveLength(1);
    expect(https.requests[0].path).toBe(`/bot${TELEGRAM_TOKEN}/sendDocument`);
    expect(https.requests[0].body.toString("latin1")).toContain('name="caption"\r\n\r\ncaption\r\n');
  });

  it("posts a Discord file as multipart with payload_json and the file", async () => {
    await act({ action: "upload-file", channel: "discord-bot", target: "C1", media: join(dir, "notes.txt") });

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("https://discord.com/api/v10/channels/C1/messages");
    expect(calls[0].headers["Content-Type"]).toMatch(/^multipart\/form-data; boundary=/);
    const body = Buffer.from(calls[0].bytes as Uint8Array).toString("latin1");
    expect(body).toContain('name="payload_json"');
    expect(body).toContain('name="files[0]"; filename="notes.txt"');
    expect(body).toContain("hello file");
  });

  it("uploads a Slack file in three steps: get an upload URL, send the bytes, complete the upload", async () => {
    const result = await act({
      action: "upload-file",
      channel: "slack-bot",
      target: "S1",
      media: join(dir, "notes.txt"),
      title: "Notes",
    });

    expect(result).toBe("uploaded notes.txt");
    expect(calls).toHaveLength(3);
    expect(calls[0].url).toBe("https://slack.com/api/files.getUploadURLExternal");
    expect(String(calls[0].body)).toContain("filename=notes.txt");
    expect(String(calls[0].body)).toContain("length=10");
    expect(calls[1].url).toBe("https://files.slack.test/u1");
    expect(Buffer.from(calls[1].bytes as Uint8Array).toString("utf8")).toBe("hello file");
    expect(calls[2].url).toBe("https://slack.com/api/files.completeUploadExternal");
    expect(jsonBody(2)).toEqual({ files: [{ id: "F1", title: "Notes" }], channel_id: "S1" });
  });

  it("keeps the caption as the initial comment and the reply as the thread of a Slack file upload", async () => {
    await act({
      action: "upload-file",
      channel: "slack-bot",
      target: "S1",
      media: join(dir, "notes.txt"),
      message: "see notes",
      replyTo: "1700000000.000100",
    });

    expect(jsonBody(2)).toEqual({
      files: [{ id: "F1", title: "notes.txt" }],
      channel_id: "S1",
      initial_comment: "see notes",
      thread_ts: "1700000000.000100",
    });
  });

  it("sends a Telegram file upload as a reply to the message named by replyTo", async () => {
    await act({ action: "upload-file", channel: "telegram", target: "123", media: join(dir, "notes.txt"), replyTo: "42" });

    const upload = https.requests[https.requests.length - 1];
    expect(upload.body.toString("utf8")).toContain('name="reply_to_message_id"\r\n\r\n42\r\n');
  });

  it("refuses a key file such as .env without a network call", async () => {
    await expect(
      act({ action: "upload-file", channel: "discord-bot", target: "C1", media: join(dir, ".env") }),
    ).rejects.toThrow(/refused/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a file outside the project", async () => {
    await expect(
      act({ action: "upload-file", channel: "discord-bot", target: "C1", media: "/etc/hostname" }),
    ).rejects.toThrow(/outside/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a file over 25 MiB without reading it", async () => {
    const big = join(dir, "big.bin");
    writeFileSync(big, "");
    truncateSync(big, 25 * 1024 * 1024 + 1);

    await expect(
      act({ action: "upload-file", channel: "discord-bot", target: "C1", media: big }),
    ).rejects.toThrow(/larger than/);
    expect(calls).toHaveLength(0);
  });

  it("requires media", async () => {
    await expect(act({ action: "upload-file", channel: "discord-bot", target: "C1" })).rejects.toThrow(/media/);
  });

  it("refuses a directory as a file", async () => {
    mkdirSync(join(dir, "folder"));

    await expect(
      act({ action: "upload-file", channel: "discord-bot", target: "C1", media: join(dir, "folder") }),
    ).rejects.toThrow(/regular file/);
    expect(calls).toHaveLength(0);
  });
});

describe("runChannelAction: send-rich", () => {
  it("posts the markdown to sendRichMessage with no parse_mode", async () => {
    const result = await act({ action: "send-rich", channel: "telegram", target: "123", message: "**bold**" });

    expect(result).toBe("sent rich");
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendRichMessage`);
    expect(jsonBody()).toEqual({ chat_id: "123", rich_message: { markdown: "**bold**" } });
    expect(jsonBody()).not.toHaveProperty("parse_mode");
  });

  it("reports the API description when Telegram rejects the rich message", async () => {
    reply = () => ({ status: 400, body: JSON.stringify({ ok: false, description: "Bad Request" }) });

    await expect(
      act({ action: "send-rich", channel: "telegram", target: "123", message: "**bold**" }),
    ).rejects.toThrow("Bad Request");
  });

  it("refuses send-rich on a channel other than Telegram", async () => {
    await expect(
      act({ action: "send-rich", channel: "discord-bot", target: "C1", message: "x" }),
    ).rejects.toThrow(/Telegram only/);
    expect(calls).toHaveLength(0);
  });
});

describe("messageChannelTool", () => {
  it("is named message_channel and requires action and channel", () => {
    const tool = messageChannelTool({ config: () => config, http });

    expect(tool.name).toBe("message_channel");
    expect(tool.inputSchema.required).toEqual(["action", "channel"]);
    expect(Object.keys(tool.inputSchema.properties)).toEqual(
      expect.arrayContaining(["action", "channel", "target", "message", "replyTo", "messageId", "emoji"]),
    );
  });

  it("refuses a message id sent as a number above 2^53, instead of rounding it", async () => {
    const tool = messageChannelTool({ config: () => config, http });

    await expect(
      tool.handler({ action: "react", channel: "discord-bot", target: "C1", messageId: Number("1234567890123456789"), emoji: "x" }),
    ).rejects.toThrow(/messageId must be a string/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a remove value that is not a boolean", async () => {
    const tool = messageChannelTool({ config: () => config, http });

    await expect(
      tool.handler({ action: "react", channel: "discord-bot", target: "C1", messageId: "5", emoji: "x", remove: "true" }),
    ).rejects.toThrow(/remove must be a boolean/);
    expect(calls).toHaveLength(0);
  });

  it("runs the action with the configured platforms", async () => {
    const tool = messageChannelTool({ config: () => config, http });

    const result = await tool.handler({ action: "react", channel: "discord-bot", target: "C1", messageId: "1001", emoji: "👍" });

    expect(result).toBe("reacted");
    expect(calls).toHaveLength(1);
  });

  it("refuses an unknown action without a network call", async () => {
    const tool = messageChannelTool({ config: () => config, http });

    await expect(tool.handler({ action: "delete", channel: "telegram", target: "123" })).rejects.toThrow(/action/);
    expect(calls).toHaveLength(0);
  });
});
