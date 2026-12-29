import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NotificationConfig } from "../../notifications/types.js";

const state = vi.hoisted(() => ({ root: "" }));
const telegram = vi.hoisted(() => ({
  requests: [] as Array<{ options: Record<string, unknown>; body: Buffer }>,
  status: 200,
  responseBody: JSON.stringify({ ok: true, result: { message_id: 12345 } }),
}));

vi.mock("../../lib/worktree-paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/worktree-paths.js")>();
  return {
    ...actual,
    validateWorkingDirectory: vi.fn(() => state.root),
  };
});

vi.mock("../../notifications/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../notifications/config.js")>();
  return {
    ...actual,
    getNotificationConfig: vi.fn(),
  };
});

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

import { getNotificationConfig } from "../../notifications/config.js";
import { buildAllTools } from "../../mcp/tool-registry.js";

const TOKEN = "123456:ABC_def-GHI";
const MAX_BYTES = 50 * 1024 * 1024;
const enabledConfig: NotificationConfig = {
  enabled: true,
  telegram: { enabled: true, botToken: TOKEN, chatId: "-1001" },
};

let project: string;
let outside: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "telegram-tool-project-"));
  outside = mkdtempSync(join(tmpdir(), "telegram-tool-outside-"));
  state.root = project;
  telegram.requests.length = 0;
  telegram.status = 200;
  telegram.responseBody = JSON.stringify({ ok: true, result: { message_id: 12345 } });
  vi.mocked(getNotificationConfig).mockReturnValue(enabledConfig);
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

function telegramTool() {
  const tool = buildAllTools({ OMC_ENABLE_TOOLS: "telegram" }).find((t) => t.name === "telegram_send_file");
  if (!tool) throw new Error("telegram_send_file is not registered");
  return tool;
}

async function send(args: Record<string, unknown>) {
  return telegramTool().handler(args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>;
}

function bodyText(index = 0): string {
  return telegram.requests[index].body.toString("latin1");
}

describe("telegram_send_file registration", () => {
  it("says which files it refuses and that other secret files are not refused", () => {
    const description = telegramTool().description;
    expect(description).toContain("Refuses .env*, *.pem, id_rsa*, .git, .omc, .claude and files over 50 MiB");
    expect(description).toContain("other secret files are not refused");
  });

  it("is not registered while the telegram group is off", () => {
    expect(buildAllTools({}).map((t) => t.name)).not.toContain("telegram_send_file");
  });

  it("is registered with the telegram category and an open-world annotation when the group is on", () => {
    const tool = telegramTool();
    expect(tool.category).toBe("telegram");
    expect(tool.annotations).toEqual({ openWorldHint: true });
  });
});

describe("telegram_send_file", () => {
  it("sends a project file as a document and reports its name, size and message id", async () => {
    writeFileSync(join(project, "notes.txt"), "hello file");

    const result = await send({ path: "notes.txt", caption: "Build log" });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("notes.txt");
    expect(result.content[0].text).toContain("10 bytes");
    expect(result.content[0].text).toContain("12345");
    expect(telegram.requests).toHaveLength(1);
    expect(telegram.requests[0].options.path).toBe(`/bot${TOKEN}/sendDocument`);
    expect(bodyText()).toContain('name="chat_id"\r\n\r\n-1001\r\n');
    expect(bodyText()).toContain('name="document"; filename="notes.txt"');
    expect(bodyText()).toContain('name="caption"\r\n\r\nBuild log');
  });

  it("sends an image as a document", async () => {
    writeFileSync(join(project, "photo.png"), Buffer.from([137, 80, 78, 71]));

    const result = await send({ path: "photo.png" });

    expect(result.isError).toBeFalsy();
    expect(telegram.requests[0].options.path).toBe(`/bot${TOKEN}/sendDocument`);
  });

  it("sends a PNG with kind auto through sendPhoto, in the photo field", async () => {
    writeFileSync(join(project, "shot.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const result = await send({ path: "shot.png", kind: "auto" });

    expect(result.isError).toBeFalsy();
    expect(telegram.requests[0].options.path).toBe(`/bot${TOKEN}/sendPhoto`);
    expect(bodyText()).toContain('name="photo"; filename="shot.png"');
  });

  it("sends a JPEG with kind image through sendPhoto", async () => {
    writeFileSync(join(project, "a.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));

    const result = await send({ path: "a.jpg", kind: "image" });

    expect(result.isError).toBeFalsy();
    expect(telegram.requests[0].options.path).toBe(`/bot${TOKEN}/sendPhoto`);
  });

  it("sends an MP4 with kind video through sendVideo", async () => {
    writeFileSync(join(project, "clip.mp4"), Buffer.from("\x00\x00\x00\x18ftypisom", "latin1"));

    const result = await send({ path: "clip.mp4", kind: "video" });

    expect(result.isError).toBeFalsy();
    expect(telegram.requests[0].options.path).toBe(`/bot${TOKEN}/sendVideo`);
    expect(bodyText()).toContain('name="video"; filename="clip.mp4"');
  });

  it("sends an Ogg file with kind voice through sendVoice", async () => {
    writeFileSync(join(project, "reply.ogg"), Buffer.from("OggS\x00\x02", "latin1"));

    const result = await send({ path: "reply.ogg", kind: "voice" });

    expect(result.isError).toBeFalsy();
    expect(telegram.requests[0].options.path).toBe(`/bot${TOKEN}/sendVoice`);
  });

  it("refuses a PNG with kind voice before any request", async () => {
    writeFileSync(join(project, "shot.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const result = await send({ path: "shot.png", kind: "voice" });

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a PNG with kind video before any request", async () => {
    writeFileSync(join(project, "shot.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const result = await send({ path: "shot.png", kind: "video" });

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("sends unknown bytes with kind auto as a document", async () => {
    writeFileSync(join(project, "notes.txt"), "plain text");

    const result = await send({ path: "notes.txt", kind: "auto" });

    expect(result.isError).toBeFalsy();
    expect(telegram.requests[0].options.path).toBe(`/bot${TOKEN}/sendDocument`);
  });

  it("refuses a kind outside file, auto, image, video and voice", async () => {
    writeFileSync(join(project, "notes.txt"), "x");

    const result = await send({ path: "notes.txt", kind: "sticker" });

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("returns an error and sends nothing when no Telegram configuration exists, and names the variables", async () => {
    vi.mocked(getNotificationConfig).mockReturnValue(null);
    writeFileSync(join(project, "notes.txt"), "x");

    const result = await send({ path: "notes.txt" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("OMC_TELEGRAM_BOT_TOKEN");
    expect(result.content[0].text).toContain("OMC_TELEGRAM_CHAT_ID");
    expect(telegram.requests).toHaveLength(0);
  });

  it("returns an error and sends nothing when the Telegram block is disabled", async () => {
    vi.mocked(getNotificationConfig).mockReturnValue({
      enabled: true,
      telegram: { enabled: false, botToken: TOKEN, chatId: "-1001" },
    });
    writeFileSync(join(project, "notes.txt"), "x");

    const result = await send({ path: "notes.txt" });

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a path outside the project root without sending anything", async () => {
    writeFileSync(join(outside, "secret.txt"), "x");

    const result = await send({ path: join(outside, "secret.txt") });

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a symbolic link inside the project that points outside it", async () => {
    writeFileSync(join(outside, "hostname.txt"), "x");
    symlinkSync(join(outside, "hostname.txt"), join(project, "link.txt"));

    const result = await send({ path: "link.txt" });

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a .env file inside the project", async () => {
    writeFileSync(join(project, ".env"), "OMC_TELEGRAM_BOT_TOKEN=x");

    const result = await send({ path: ".env" });

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a file under .git", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "config"), "[core]");

    const result = await send({ path: ".git/config" });

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a file over 50 MiB without sending anything", async () => {
    const filePath = join(project, "big.bin");
    writeFileSync(filePath, "");
    truncateSync(filePath, MAX_BYTES + 1);

    const result = await send({ path: "big.bin" });

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a caption longer than 1024 characters without sending anything", async () => {
    writeFileSync(join(project, "notes.txt"), "x");

    const result = await send({ path: "notes.txt", caption: "c".repeat(1025) });

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("refuses a call without a path", async () => {
    const result = await send({});

    expect(result.isError).toBe(true);
    expect(telegram.requests).toHaveLength(0);
  });

  it("returns the HTTP error without the bot token, even when Telegram echoes it", async () => {
    writeFileSync(join(project, "notes.txt"), "x");
    telegram.status = 401;
    telegram.responseBody = JSON.stringify({ ok: false, description: `Unauthorized for ${TOKEN}` });

    const result = await send({ path: "notes.txt" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("HTTP 401");
    expect(result.content[0].text).not.toContain(TOKEN);
    expect(result.content[0].text).toContain("****");
  });

  it("frames the result as untrusted output", async () => {
    writeFileSync(join(project, "notes.txt"), "x");

    const result = await send({ path: "notes.txt" });

    expect(result.content[0].text).toContain("--- UNTRUSTED CLI RESPONSE (telegram_send_file:telegram) ---");
    expect(result.content[0].text).toContain("--- END UNTRUSTED CLI RESPONSE ---");
  });
});
