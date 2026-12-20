import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NotificationConfig } from "../types.js";
import { getReplyListenerPlatformConfig, isEventEnabled } from "../config.js";

const ORIGINAL_ENV = process.env;

function resetOmcEnv(): void {
  process.env = { ...ORIGINAL_ENV };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("OMC_")) delete process.env[key];
  }
}

function mockConfigFile(rawConfig: Record<string, unknown>): void {
  vi.doMock("fs", () => ({
    existsSync: vi.fn(() => true),
    readFileSync: vi.fn(() => JSON.stringify(rawConfig)),
  }));
}

describe("reply listener credentials of disabled platforms", () => {
  beforeEach(() => {
    resetOmcEnv();
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  it("returns no Telegram credentials when the top-level Telegram block is disabled", () => {
    const config = {
      enabled: true,
      telegram: { enabled: false, botToken: "123456:ABCdef", chatId: "999" },
    } as unknown as NotificationConfig;

    const result = getReplyListenerPlatformConfig(config);

    expect(result.telegramBotToken).toBeUndefined();
    expect(result.telegramChatId).toBeUndefined();
  });

  it("returns no Discord Bot or Slack Bot credentials when those blocks are disabled", () => {
    const config = {
      enabled: true,
      "discord-bot": {
        enabled: false,
        botToken: "disc-tok",
        channelId: "123456789012345678",
      },
      "slack-bot": {
        enabled: false,
        appToken: "xapp-1",
        botToken: "xoxb-1",
        channelId: "C12345678",
      },
    } as unknown as NotificationConfig;

    const result = getReplyListenerPlatformConfig(config);

    expect(result.discordBotToken).toBeUndefined();
    expect(result.discordChannelId).toBeUndefined();
    expect(result.slackAppToken).toBeUndefined();
    expect(result.slackBotToken).toBeUndefined();
    expect(result.slackChannelId).toBeUndefined();
  });

  it("keeps the credentials of an enabled event-level Telegram block", () => {
    const config = {
      enabled: true,
      telegram: { enabled: false, botToken: "123456:ABCdef", chatId: "999" },
      events: {
        "session-end": {
          enabled: true,
          telegram: { enabled: true, botToken: "123456:EVENT", chatId: "888" },
        },
      },
    } as unknown as NotificationConfig;

    const result = getReplyListenerPlatformConfig(config);

    expect(result.telegramBotToken).toBe("123456:EVENT");
    expect(result.telegramChatId).toBe("888");
  });
});

describe("isEventEnabled with event-level platform overrides", () => {
  beforeEach(() => {
    resetOmcEnv();
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  it("is false when the event disables the only platform enabled at top level", () => {
    process.env.OMC_DISCORD = "1";
    const config = {
      enabled: true,
      discord: { enabled: true, webhookUrl: "https://discord.com/api/webhooks/1/a" },
      events: {
        "session-end": {
          enabled: true,
          discord: { enabled: false, webhookUrl: "https://discord.com/api/webhooks/1/a" },
        },
      },
    } as unknown as NotificationConfig;

    expect(isEventEnabled(config, "session-end")).toBe(false);
  });
});

describe("file config mentions and reply env overrides", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    resetOmcEnv();
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("trims a valid file mention when no platform env var is set", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        discord: {
          enabled: true,
          webhookUrl: "https://discord.com/api/webhooks/1/a",
          mention: "  <@12345678901234567>  ",
        },
      },
    });
    const { getNotificationConfig } = await import("../config.js");

    expect(getNotificationConfig()?.discord?.mention).toBe("<@12345678901234567>");
  });

  it("drops an invalid file mention when no platform env var is set", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        discord: {
          enabled: true,
          webhookUrl: "https://discord.com/api/webhooks/1/a",
          mention: "@everyone",
        },
      },
    });
    const { getNotificationConfig } = await import("../config.js");

    expect(getNotificationConfig()?.discord?.mention).toBeUndefined();
  });

  it("keeps a Slack file mention as written when no platform env var is set", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        slack: {
          enabled: true,
          webhookUrl: "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXX",
          mention: "<!here|here>",
        },
      },
    });
    const { getNotificationConfig } = await import("../config.js");

    expect(getNotificationConfig()?.slack?.mention).toBe("<!here|here>");
  });

  it("lets OMC_REPLY_ENABLED=false turn off reply listening enabled in the file", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        telegram: { enabled: true, botToken: "123:abc", chatId: "1" },
        reply: { enabled: true },
      },
    });
    process.env.OMC_REPLY_ENABLED = "false";
    const { getReplyConfig } = await import("../config.js");

    expect(getReplyConfig()).toBeNull();
  });

  it("lets OMC_REPLY_INCLUDE_PREFIX=true override includePrefix false in the file", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        telegram: { enabled: true, botToken: "123:abc", chatId: "1" },
        reply: { enabled: true, includePrefix: false },
      },
    });
    process.env.OMC_REPLY_INCLUDE_PREFIX = "true";
    const { getReplyConfig } = await import("../config.js");

    expect(getReplyConfig()?.includePrefix).toBe(true);
  });
});
