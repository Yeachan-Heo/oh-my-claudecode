import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { sendZaloBot } from "../platforms/zalo-bot.js";
import type { NotificationPayload } from "../types.js";

const TOKEN = "123456:secret-token";
const CHAT = "chat-home";

let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zalo-bot-send-"));
  env = { HOME: dir, OMC_ZALO_BOT_TOKEN: TOKEN, OMC_ZALO_BOT_HOME_CHANNEL: CHAT };
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

function payload(message: string): NotificationPayload {
  return { event: "session-idle", sessionId: "s", message, timestamp: "t" };
}

describe("Zalo Bot send", () => {
  it("sends a text over 2000 characters in parts and reports failure when a part answers ok: false", async () => {
    const texts: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      texts.push((JSON.parse(String(init.body)) as { text: string }).text);
      const answer = texts.length === 1 ? { ok: true, result: {} } : { ok: false, error_code: 400, description: "Bad Request: chat not found" };
      return new Response(JSON.stringify(answer), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendZaloBot(payload("x".repeat(2500)), env);

    expect(texts.map((text) => text.length)).toEqual([2000, 500]);
    expect(result).toEqual({
      platform: "zalo-bot",
      success: false,
      error: "Zalo Bot send failed: error_code 400: Bad Request: chat not found",
    });
    expect(result.error).not.toContain(TOKEN);
  });
});
