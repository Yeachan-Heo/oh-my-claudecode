import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = process.env;

function mockConfigFile(rawConfig: Record<string, unknown>): void {
  vi.doMock("fs", () => ({
    existsSync: vi.fn(() => true),
    readFileSync: vi.fn(() => JSON.stringify(rawConfig)),
  }));
}

function telegramReplyConfig(replyFields: Record<string, unknown>): Record<string, unknown> {
  return {
    notifications: {
      enabled: true,
      telegram: { enabled: true, botToken: "t", chatId: "-1001234567890" },
      reply: { enabled: true, ...replyFields },
    },
  };
}

describe("Telegram reply senders", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
    delete process.env.OMC_REPLY_TELEGRAM_USER_IDS;
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    vi.doUnmock("fs");
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("takes the authorized senders from the reply config", async () => {
    mockConfigFile(telegramReplyConfig({ authorizedTelegramUserIds: ["424242"] }));
    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()?.authorizedTelegramUserIds).toEqual(["424242"]);
  });

  it("takes the senders from OMC_REPLY_TELEGRAM_USER_IDS first and drops invalid IDs", async () => {
    process.env.OMC_REPLY_TELEGRAM_USER_IDS = "424242,not-an-id";
    mockConfigFile(telegramReplyConfig({ authorizedTelegramUserIds: ["111111"] }));
    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()?.authorizedTelegramUserIds).toEqual(["424242"]);
  });

  it("is empty when no sender is configured, so every Telegram sender is rejected", async () => {
    mockConfigFile(telegramReplyConfig({}));
    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()?.authorizedTelegramUserIds).toEqual([]);
  });

  it("warns at start when a group chat has no authorized senders", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockConfigFile(telegramReplyConfig({}));
    const { getReplyConfig } = await import("../config.js");
    getReplyConfig();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Telegram group replies are rejected"));
  });
});
