import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "fs";
import { EventEmitter } from "events";
import { tmpdir } from "os";
import { join } from "path";
import type { TelegramNotificationConfig } from "../types.js";
import { ChannelApiError, defaultChannelHttp, telegramDestination, type HttpRequest } from "../channel-transports.js";
import { SendNetworkError } from "../send-failure.js";

// One fake Telegram endpoint: every https.request is recorded with its options, the bytes written to it and what happened to it.
const telegram = vi.hoisted(() => ({
  requests: [] as Array<{
    options: Record<string, unknown>;
    body: Buffer;
    destroyed: boolean;
    responseTimeoutMs?: number;
    writes: number;
    endCalls: number;
    socketConnecting?: boolean;
    secureConnectEvents: number;
  }>,
  status: 200,
  responseBody: JSON.stringify({ ok: true, result: { message_id: 12345 } }),
  responseHeaders: {} as Record<string, string | string[] | undefined>,
  // How the answer ends: with its whole body, or aborted, closed, or stalled until the request timeout before the body ends.
  responseEnd: "complete" as "complete" | "aborted" | "closed" | "timeout",
  // Whether the socket reaches secureConnect. False models a failure while DNS/connect is still in flight.
  socketConnected: true,
  // Model a keep-alive socket that is already connected when the request takes it.
  reusedSocket: false,
  // Emit body bytes before an aborted/closed response interrupts, as a mid-body cut-off does.
  bodyBeforeAbort: false,
  // A request-level error or timeout in place of any answer.
  requestError: undefined as string | undefined,
  requestTimeout: false,
  // Answer as soon as the first file chunk arrives, before the upload has ended.
  respondDuringUpload: false,
}));

// Replaces what fs.statSync reports for one path, so the file looks changed or missing between the check and the read.
// Also keeps the created streams, so a test can see whether the upload canceled its file read.
const fsHooks = vi.hoisted(() => ({
  statOverride: undefined as ((path: string) => { isFile(): boolean; size: number } | undefined) | undefined,
  streams: [] as Array<{ destroyed: boolean }>,
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    statSync: (path: string) => fsHooks.statOverride?.(path) ?? actual.statSync(path),
    createReadStream: ((...args: Parameters<typeof actual.createReadStream>) => {
      const stream = actual.createReadStream(...args);
      fsHooks.streams.push(stream);
      return stream;
    }) as typeof actual.createReadStream,
  };
});

vi.mock("https", async () => {
  const { EventEmitter } = await import("events");
  return {
    request: vi.fn((options: Record<string, unknown>, callback: (res: unknown) => void) => {
      const record = {
        options,
        body: Buffer.alloc(0),
        destroyed: false,
        responseTimeoutMs: undefined as number | undefined,
        writes: 0,
        endCalls: 0,
        socketConnecting: undefined as boolean | undefined,
        secureConnectEvents: 0,
      };
      telegram.requests.push(record);
      const req = new EventEmitter() as import("events").EventEmitter & {
        write(chunk: Buffer | string): boolean;
        destroy(): void;
        setTimeout(ms: number): unknown;
        end(chunk?: Buffer | string): void;
      };
      let responded = false;
      const respond = () => {
        if (responded) return;
        responded = true;
        if (telegram.requestError !== undefined) {
          req.emit("error", new Error(telegram.requestError));
          return;
        }
        if (telegram.requestTimeout) {
          req.emit("timeout");
          return;
        }
        const res = new EventEmitter() as import("events").EventEmitter & Record<string, unknown>;
        res.statusCode = telegram.status;
        res.headers = telegram.responseHeaders;
        res.complete = false;
        callback(res);
        req.emit("response", res);
        if (telegram.responseEnd === "timeout") {
          req.emit("timeout");
          return;
        }
        if (telegram.responseEnd === "aborted") {
          if (telegram.bodyBeforeAbort) res.emit("data", Buffer.from(telegram.responseBody));
          res.emit("aborted");
          return;
        }
        if (telegram.responseEnd === "closed") {
          if (telegram.bodyBeforeAbort) res.emit("data", Buffer.from(telegram.responseBody));
          res.emit("close");
          return;
        }
        res.complete = true;
        res.emit("data", Buffer.from(telegram.responseBody));
        res.emit("end");
      };
      req.write = (chunk: Buffer | string) => {
        record.writes += 1;
        if (record.writes === 1) {
          const socket = Object.assign(new EventEmitter(), { connecting: !telegram.reusedSocket });
          record.socketConnecting = socket.connecting;
          req.emit("socket", socket);
          if (!telegram.reusedSocket && telegram.socketConnected) {
            record.secureConnectEvents += 1;
            socket.emit("secureConnect");
          }
        }
        record.body = Buffer.concat([record.body, Buffer.from(chunk)]);
        // The first write is the multipart head; the second is the first file chunk.
        if (telegram.respondDuringUpload && record.writes === 2) {
          telegram.respondDuringUpload = false;
          respond();
        }
        return true;
      };
      req.destroy = () => {
        record.destroyed = true;
      };
      // ClientRequest has setTimeout; the upload sets the response wait after the file is sent.
      req.setTimeout = (ms: number) => {
        record.responseTimeoutMs = ms;
        return req;
      };
      req.end = (chunk?: Buffer | string) => {
        record.endCalls += 1;
        if (chunk !== undefined) req.write(chunk);
        setImmediate(respond);
      };
      return req;
    }),
  };
});

import { sendTelegramDocument, type TelegramDocumentInput } from "../index.js";

const TOKEN = "123456:ABC_def-GHI";
const config: TelegramNotificationConfig = { enabled: true, botToken: TOKEN, chatId: "-1001" };
const MAX_BYTES = 50 * 1024 * 1024;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "telegram-document-"));
  telegram.requests.length = 0;
  telegram.status = 200;
  telegram.responseBody = JSON.stringify({ ok: true, result: { message_id: 12345 } });
  telegram.responseHeaders = {};
  telegram.responseEnd = "complete";
  telegram.socketConnected = true;
  telegram.reusedSocket = false;
  telegram.bodyBeforeAbort = false;
  telegram.requestError = undefined;
  telegram.requestTimeout = false;
  telegram.respondDuringUpload = false;
  fsHooks.statOverride = undefined;
  fsHooks.streams.length = 0;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function bodyText(index = 0): string {
  return telegram.requests[index].body.toString("latin1");
}

function declaredLength(index = 0): number {
  return (telegram.requests[index].options.headers as Record<string, number>)["Content-Length"];
}

describe("sendTelegramDocument", () => {
  it("posts the file as a multipart document to sendDocument and returns the message id", async () => {
    const filePath = join(dir, "notes.txt");
    writeFileSync(filePath, "hello file");

    const input: TelegramDocumentInput = { filePath, fileName: "notes.txt" };
    const result = await sendTelegramDocument(config, input);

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

  it("reports success without a message id when a 2xx response is not valid JSON", async () => {
    const filePath = join(dir, "notes.txt");
    writeFileSync(filePath, "hello file");
    telegram.responseBody = "not json";

    const result = await sendTelegramDocument(config, { filePath, fileName: "notes.txt" });

    expect(result.success).toBe(true);
    expect(result.messageId).toBeUndefined();
    expect(result).toEqual({ platform: "telegram", success: true, messageId: undefined });
  });

  it("declares the exact Content-Length of the body it writes", async () => {
    const filePath = join(dir, "data.bin");
    writeFileSync(filePath, Buffer.from([0, 1, 2, 255]));

    await sendTelegramDocument(config, { filePath, fileName: "data.bin", caption: "Caption with ünïcode" });

    expect(declaredLength()).toBe(telegram.requests[0].body.length);
  });

  it("uploads an empty file with the exact Content-Length of its body", async () => {
    const filePath = join(dir, "empty.log");
    writeFileSync(filePath, "");

    const result = await sendTelegramDocument(config, { filePath, fileName: "empty.log" });

    expect(result).toEqual({ platform: "telegram", success: true, messageId: "12345" });
    expect(bodyText()).toContain('filename="empty.log"');
    expect(declaredLength()).toBe(telegram.requests[0].body.length);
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

    expect(result).toEqual({ platform: "telegram", success: false, error: "Not a regular file" });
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

    expect(result).toEqual({ platform: "telegram", success: false, error: "Cannot read file (ENOENT)" });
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

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 401: Unauthorized",
      retry: { delivered: "no", refusedKey: true },
    });
  });

  it("carries the Retry-After header on a failed 429 upload", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.status = 429;
    telegram.responseBody = "Too Many Requests";
    telegram.responseHeaders = { "retry-after": "7" };

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 429",
      retry: { delivered: "no", afterMs: 7000 },
    });
  });

  it("prefers Telegram's retry_after in a 429 body over the Retry-After header on upload", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.status = 429;
    telegram.responseBody = JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 3 } });
    telegram.responseHeaders = { "retry-after": "7" };

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 429: Too Many Requests",
      retry: { delivered: "no", afterMs: 3000 },
    });
  });

  it("cancels the file read and the request when Telegram answers before the upload ends", async () => {
    const filePath = join(dir, "large.bin");
    writeFileSync(filePath, Buffer.alloc(256 * 1024, 0x61));
    telegram.respondDuringUpload = true;
    telegram.status = 413;
    telegram.responseBody = JSON.stringify({ ok: false, description: "Request Entity Too Large" });

    const result = await sendTelegramDocument(config, { filePath, fileName: "large.bin" });

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 413: Request Entity Too Large",
      refusal: "part",
    });
    expect(fsHooks.streams[0].destroyed).toBe(true);
    expect(telegram.requests[0].destroyed).toBe(true);
    const bodyAtError = telegram.requests[0].body.length;
    expect(bodyAtError).toBeLessThan(declaredLength());
    expect(telegram.requests[0].endCalls).toBe(0);
    // Give the file read a turn to prove the canceled stream sends no multipart tail after the error was returned.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(telegram.requests[0].endCalls).toBe(0);
    expect(telegram.requests[0].body.length).toBe(bodyAtError);
    const contentType = (telegram.requests[0].options.headers as Record<string, string>)["Content-Type"];
    const boundary = contentType.split("boundary=")[1];
    expect(bodyText()).not.toContain(`--${boundary}--`);
  });

  it("sends only the bytes of the size it checked when the file grows after the check", async () => {
    const filePath = join(dir, "build.log");
    writeFileSync(filePath, "0123456789");
    fsHooks.statOverride = (path) => (path === filePath ? { isFile: () => true, size: 5 } : undefined);

    const result = await sendTelegramDocument(config, { filePath, fileName: "build.log" });

    expect(result.success).toBe(true);
    expect(bodyText()).toContain("01234");
    expect(bodyText()).not.toContain("56789");
    expect(declaredLength()).toBe(telegram.requests[0].body.length);
  });

  it("fails and destroys the request when the file shrinks after the check", async () => {
    const filePath = join(dir, "partial.log");
    writeFileSync(filePath, "01234");
    fsHooks.statOverride = (path) => (path === filePath ? { isFile: () => true, size: 10 } : undefined);

    const result = await sendTelegramDocument(config, { filePath, fileName: "partial.log" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "File changed while reading" });
    expect(telegram.requests[0].destroyed).toBe(true);
  });

  it("fails and destroys the request when the file cannot be read after the check", async () => {
    const filePath = join(dir, "removed.log");
    fsHooks.statOverride = (path) => (path === filePath ? { isFile: () => true, size: 3 } : undefined);

    const result = await sendTelegramDocument(config, { filePath, fileName: "removed.log" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "Cannot read file (ENOENT)" });
    expect(telegram.requests[0].destroyed).toBe(true);
  });

  it("masks the bot token in a request error", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.requestError = `connect ECONNREFUSED api.telegram.org/bot${TOKEN}/sendDocument`;

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "connect ECONNREFUSED api.telegram.org/bot****/sendDocument",
      retry: { delivered: "unknown" },
    });
  });

  it("reports a request timeout and destroys the request", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.requestTimeout = true;

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "Request timeout", retry: { delivered: "unknown" } });
    expect(telegram.requests[0].destroyed).toBe(true);
  });

  it("reports a response that is aborted before its body ends", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.responseEnd = "aborted";

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "Response aborted", retry: { delivered: "unknown" } });
    expect(telegram.requests[0].destroyed).toBe(true);
  });

  it("keeps the 429 status and Retry-After when the response body stalls until the timeout", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.status = 429;
    telegram.responseHeaders = { "retry-after": "7" };
    telegram.responseEnd = "timeout";

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 429",
      retry: { delivered: "no", afterMs: 7000 },
    });
  });

  it("keeps Telegram's retry_after from a buffered 429 body when the response is interrupted", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.status = 429;
    telegram.responseBody = JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 5 } });
    telegram.responseEnd = "aborted";
    telegram.bodyBeforeAbort = true;

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 429",
      retry: { delivered: "no", afterMs: 5000 },
    });
  });

  it("keeps the Retry-After of an aborted 429 upload", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.status = 429;
    telegram.responseHeaders = { "retry-after": "7" };
    telegram.responseEnd = "aborted";

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 429",
      retry: { delivered: "no", afterMs: 7000 },
    });
  });

  it("marks an aborted 401 upload as a refused key", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.status = 401;
    telegram.responseEnd = "aborted";

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "HTTP 401",
      retry: { delivered: "no", refusedKey: true },
    });
  });

  it("gives an aborted 400 upload no retry hint", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.status = 400;
    telegram.responseEnd = "aborted";

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "HTTP 400", refusal: "part" });
  });

  it("keeps the transport retry on an aborted 200 upload", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.status = 200;
    telegram.responseEnd = "aborted";

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "Response aborted", retry: { delivered: "unknown" } });
  });

  it("resolves when the response closes before its body ends", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.responseEnd = "closed";

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "Response aborted", retry: { delivered: "unknown" } });
  });

  it("marks a transport failure before the upload completes as not delivered", async () => {
    const filePath = join(dir, "large.bin");
    writeFileSync(filePath, Buffer.alloc(64 * 1024, 0x61));
    telegram.respondDuringUpload = true;
    telegram.requestError = "socket hang up";

    const result = await sendTelegramDocument(config, { filePath, fileName: "large.bin" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "socket hang up", retry: { delivered: "no" } });
  });

  it("marks a small upload that fails before the connection is up as not delivered", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.socketConnected = false;
    telegram.requestError = "getaddrinfo ENOTFOUND api.telegram.org";

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({
      platform: "telegram",
      success: false,
      error: "getaddrinfo ENOTFOUND api.telegram.org",
      retry: { delivered: "no" },
    });
  });

  it("marks a request error after sending on a reused socket as possibly delivered", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.reusedSocket = true;
    telegram.requestError = "socket hang up";

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "socket hang up", retry: { delivered: "unknown" } });
    expect(telegram.requests[0].socketConnecting).toBe(false);
    expect(telegram.requests[0].secureConnectEvents).toBe(0);
  });

  it("marks a request timeout after sending on a reused socket as possibly delivered", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");
    telegram.reusedSocket = true;
    telegram.requestTimeout = true;

    const result = await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(result).toEqual({ platform: "telegram", success: false, error: "Request timeout", retry: { delivered: "unknown" } });
    expect(telegram.requests[0].destroyed).toBe(true);
    expect(telegram.requests[0].socketConnecting).toBe(false);
    expect(telegram.requests[0].secureConnectEvents).toBe(0);
  });

  it("waits 60 s for the answer once the file is sent, not the 10 s limit of the upload", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");

    await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(telegram.requests[0].options.timeout).toBe(10_000);
    expect(telegram.requests[0].responseTimeoutMs).toBe(60_000);
  });

  it("routes the upload through the HTTPS proxy only when one is configured", async () => {
    const filePath = join(dir, "a.txt");
    writeFileSync(filePath, "x");

    await sendTelegramDocument(config, { filePath, fileName: "a.txt" });
    process.env.HTTPS_PROXY = "http://proxy.example:3128";
    await sendTelegramDocument(config, { filePath, fileName: "a.txt" });

    expect(telegram.requests[0].options.createConnection).toBeUndefined();
    expect(typeof telegram.requests[1].options.createConnection).toBe("function");
  });
});

// defaultChannelHttp sends a Telegram call through telegramCall. These cases mirror the sendTelegram ones in dispatcher.test.ts.
describe("defaultChannelHttp Telegram call retry hint by connection state", () => {
  const call: HttpRequest = {
    method: "POST",
    url: `https://api.telegram.org/bot${TOKEN}/sendMessage`,
    headers: {},
    body: JSON.stringify({ chat_id: "-1001", text: "hi" }),
  };

  beforeEach(() => {
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("http_proxy", "");
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // The https request reports its socket, then fails. A reused socket is already connected, so the message may have left.
  it.each([
    ["error", "before secureConnect", "no"],
    ["timeout", "before secureConnect", "no"],
    ["error", "after secureConnect", "unknown"],
    ["timeout", "after secureConnect", "unknown"],
    ["error", "on a reused socket", "unknown"],
    ["timeout", "on a reused socket", "unknown"],
  ] as const)("%s %s gives retry.delivered %s", async (kind, moment, delivered) => {
    const { request } = await import("https");
    vi.mocked(request).mockImplementationOnce(() => {
      const req = new EventEmitter();
      Object.assign(req, {
        write: vi.fn(),
        destroy: vi.fn(),
        end: vi.fn(() => {
          const socket = Object.assign(new EventEmitter(), { connecting: moment !== "on a reused socket" });
          req.emit("socket", socket);
          if (moment === "after secureConnect") socket.emit("secureConnect");
          if (kind === "error") req.emit("error", new Error("socket hang up"));
          else req.emit("timeout");
        }),
      });
      return req as any;
    });

    const caught = await defaultChannelHttp(call).then(() => undefined, (error: unknown) => error);

    expect(caught).toBeInstanceOf(SendNetworkError);
    expect((caught as SendNetworkError).message).toBe(kind === "error" ? "socket hang up" : "Request timeout");
    expect((caught as SendNetworkError).retry).toEqual({ delivered });
  });
});

describe("defaultChannelHttp Telegram interrupted answer hints", () => {
  const config = { botToken: TOKEN, chatId: "-1001" };

  it("keeps credential text out of the destination target for a malformed token", () => {
    const destination = telegramDestination({ botToken: "MALFORMEDSECRET", chatId: "-1001" }, defaultChannelHttp);

    expect(destination.target).toBe(":-1001");
    expect(destination.target).not.toContain("MALFORMEDSECRET");
  });

  it("keeps the 429 status and Retry-After when the body stalls until the timeout", async () => {
    telegram.status = 429;
    telegram.responseHeaders = { "retry-after": "7" };
    telegram.responseEnd = "timeout";

    const caught = await telegramDestination(config, defaultChannelHttp)
      .sendText("hi", false)
      .then(() => undefined, (error: unknown) => error);

    expect(caught).toBeInstanceOf(ChannelApiError);
    expect((caught as ChannelApiError).retry).toEqual({ delivered: "no", afterMs: 7000 });
    expect(telegram.requests[0].destroyed).toBe(true);
  });

  it("keeps Telegram's retry_after from a buffered 429 body when the response is aborted", async () => {
    telegram.status = 429;
    telegram.responseBody = JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 4 } });
    telegram.responseEnd = "aborted";
    telegram.bodyBeforeAbort = true;

    const caught = await telegramDestination(config, defaultChannelHttp)
      .sendText("hi", false)
      .then(() => undefined, (error: unknown) => error);

    expect(caught).toBeInstanceOf(ChannelApiError);
    expect((caught as ChannelApiError).retry).toEqual({ delivered: "no", afterMs: 4000 });
    expect(telegram.requests[0].destroyed).toBe(true);
  });

  it("keeps refusedKey when a 401 answer is aborted before its body ends", async () => {
    telegram.status = 401;
    telegram.responseEnd = "aborted";

    const caught = await telegramDestination(config, defaultChannelHttp)
      .sendText("hi", false)
      .then(() => undefined, (error: unknown) => error);

    expect(caught).toBeInstanceOf(ChannelApiError);
    expect((caught as ChannelApiError).retry).toEqual({ delivered: "no", refusedKey: true });
    expect(telegram.requests[0].destroyed).toBe(true);
  });

  it("gives a permanent 400 refusal no retry hint when its body stalls", async () => {
    telegram.status = 400;
    telegram.responseEnd = "timeout";

    const caught = await telegramDestination(config, defaultChannelHttp)
      .sendText("hi", false)
      .then(() => undefined, (error: unknown) => error);

    expect(caught).toBeInstanceOf(ChannelApiError);
    expect((caught as ChannelApiError).retry).toBeUndefined();
  });

  it("treats a stalled 2xx answer as possibly delivered", async () => {
    telegram.responseEnd = "timeout";

    const caught = await defaultChannelHttp({
      method: "POST",
      url: `https://api.telegram.org/bot${TOKEN}/sendMessage`,
      headers: {},
      body: JSON.stringify({ chat_id: "-1001", text: "hi" }),
    }).then(() => undefined, (error: unknown) => error);

    expect(caught).toBeInstanceOf(SendNetworkError);
    expect((caught as SendNetworkError).retry).toEqual({ delivered: "unknown" });
  });
});
