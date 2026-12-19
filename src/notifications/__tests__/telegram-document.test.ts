import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { TelegramNotificationConfig } from "../types.js";

// One fake Telegram endpoint: every https.request is recorded with its options and the bytes written to it.
const telegram = vi.hoisted(() => ({
  requests: [] as Array<{ options: Record<string, unknown>; body: Buffer }>,
  status: 200,
  responseBody: JSON.stringify({ ok: true, result: { message_id: 12345 } }),
}));

vi.mock("https", async () => {
  const { EventEmitter } = await import("events");
  return {
    request: vi.fn((options: Record<string, unknown>, callback: (res: unknown) => void) => {
      const record = { options, body: Buffer.alloc(0) };
      telegram.requests.push(record);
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
          res.statusCode = telegram.status;
          callback(res);
          res.emit("data", Buffer.from(telegram.responseBody));
          res.emit("end");
        });
      };
      return req;
    }),
  };
});

import { sendTelegramDocument } from "../dispatcher.js";

const TOKEN = "123456:ABC_def-GHI";
const config: TelegramNotificationConfig = { enabled: true, botToken: TOKEN, chatId: "-1001" };
const MAX_BYTES = 50 * 1024 * 1024;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "telegram-document-"));
  telegram.requests.length = 0;
  telegram.status = 200;
  telegram.responseBody = JSON.stringify({ ok: true, result: { message_id: 12345 } });
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function bodyText(index = 0): string {
  return telegram.requests[index].body.toString("latin1");
}

describe("sendTelegramDocument", () => {
  it("posts the file as a multipart document to sendDocument and returns the message id", async () => {
    const filePath = join(dir, "notes.txt");
    writeFileSync(filePath, "hello file");

    const result = await sendTelegramDocument(config, { filePath, fileName: "notes.txt" });

    expect(result).toEqual({ platform: "telegram", success: true, messageId: "12345" });
    expect(telegram.requests).toHaveLength(1);
    const request = telegram.requests[0];
    expect(request.options.path).toBe(`/bot${TOKEN}/sendDocument`);
    expect(request.options.method).toBe("POST");
    const contentType = (request.options.headers as Record<string, string>)["Content-Type"];
    expect(contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(bodyText()).toContain('name="chat_id"\r\n\r\n-1001\r\n');
    expect(bodyText()).toContain('name="document"; filename="notes.txt"');
    expect(bodyText()).toContain("hello file");
  });

  it("declares the exact Content-Length of the body it writes", async () => {
    const filePath = join(dir, "data.bin");
    writeFileSync(filePath, Buffer.from([0, 1, 2, 255]));

    await sendTelegramDocument(config, { filePath, fileName: "data.bin", caption: "Caption with ünïcode" });

    const declared = (telegram.requests[0].options.headers as Record<string, number>)["Content-Length"];
    expect(declared).toBe(telegram.requests[0].body.length);
  });

  it("adds the caption field when a caption is given", async () => {
    const filePath = join(dir, "log.txt");
    writeFileSync(filePath, "x");

    await sendTelegramDocument(config, { filePath, fileName: "log.txt", caption: "Build log" });

    expect(bodyText()).toContain('name="caption"\r\n\r\nBuild log\r\n');
  });

  it("sends an image file as a document too, not as a photo", async () => {
    const filePath = join(dir, "photo.png");
    writeFileSync(filePath, Buffer.from([137, 80, 78, 71]));

    await sendTelegramDocument(config, { filePath, fileName: "photo.png" });

    expect(telegram.requests[0].options.path).toBe(`/bot${TOKEN}/sendDocument`);
    expect(bodyText()).toContain('name="document"; filename="photo.png"');
    expect(bodyText()).not.toContain("sendPhoto");
  });

  it("removes quotes and line breaks from the file name in the part header", async () => {
    const filePath = join(dir, "plain.txt");
    writeFileSync(filePath, "x");

    await sendTelegramDocument(config, { filePath, fileName: 'a"b\r\nc.txt' });

    expect(bodyText()).toContain('filename="a_b__c.txt"');
  });

  it("refuses a directory without sending a request", async () => {
    const subdir = join(dir, "folder");
    mkdirSync(subdir);

    const result = await sendTelegramDocument(config, { filePath: subdir, fileName: "folder" });

    expect(result.success).toBe(false);
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a file over 50 MiB without sending a request", async () => {
    const filePath = join(dir, "big.bin");
    writeFileSync(filePath, "");
    truncateSync(filePath, MAX_BYTES + 1);

    const result = await sendTelegramDocument(config, { filePath, fileName: "big.bin" });

    expect(result.success).toBe(false);
    expect(result.error).toContain("larger than");
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a missing file without sending a request", async () => {
    const result = await sendTelegramDocument(config, { filePath: join(dir, "missing.txt"), fileName: "missing.txt" });

    expect(result.success).toBe(false);
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a bot token with the wrong format without sending a request", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");

    const result = await sendTelegramDocument({ ...config, botToken: "not-a-token" }, { filePath, fileName: "a.txt" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "Invalid bot token format" });
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a disabled Telegram configuration without sending a request", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");

    const result = await sendTelegramDocument({ ...config, enabled: false }, { filePath, fileName: "a.txt" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "Not configured" });
    expect(telegram.requests).toHaveLength(0);
  });

  it("reports the HTTP status and the Telegram description on a failed upload", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.status = 401;
    telegram.responseBody = JSON.stringify({ ok: false, description: "Unauthorized" });

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "HTTP 401: Unauthorized" });
  });
});
