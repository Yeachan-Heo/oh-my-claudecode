import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

type RawConfig = Record<string, unknown> | null;

const VALID_DISCORD_USER_ID = "123456789012345678";
const ORIGINAL_ENV = process.env;

function mockConfigFile(rawConfig: RawConfig): void {
  vi.doMock("fs", () => ({
    existsSync: vi.fn(() => rawConfig !== null),
    readFileSync: vi.fn(() => JSON.stringify(rawConfig ?? {})),
  }));
}

/** The printed warnings whose text contains `text`: a once-per-process warning is counted by its text. */
function warningsContaining(warnSpy: { mock: { calls: unknown[][] } }, text: string): unknown[][] {
  return warnSpy.mock.calls.filter(([message]) => String(message).includes(text));
}

describe("reply config", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
    delete process.env.OMC_REPLY_ENABLED;
    delete process.env.OMC_REPLY_POLL_INTERVAL_MS;
    delete process.env.OMC_REPLY_RATE_LIMIT;
    delete process.env.OMC_REPLY_DISCORD_USER_IDS;
    delete process.env.OMC_REPLY_INCLUDE_PREFIX;
    delete process.env.OMC_DISCORD_NOTIFIER_BOT_TOKEN;
    delete process.env.OMC_DISCORD_NOTIFIER_CHANNEL;
    delete process.env.OMC_DISCORD_WEBHOOK_URL;
    delete process.env.OMC_DISCORD_MENTION;
    delete process.env.OMC_TELEGRAM_BOT_TOKEN;
    delete process.env.OMC_TELEGRAM_NOTIFIER_BOT_TOKEN;
    delete process.env.OMC_TELEGRAM_CHAT_ID;
    delete process.env.OMC_TELEGRAM_NOTIFIER_CHAT_ID;
    delete process.env.OMC_TELEGRAM_NOTIFIER_UID;
    delete process.env.OMC_SLACK_WEBHOOK_URL;
    delete process.env.OMC_REPLY_TELEGRAM_USER_IDS;
    delete process.env.OMC_REPLY_SLACK_USER_IDS;
    delete process.env.OMC_FEISHU;
    delete process.env.OMC_FEISHU_AUTHORIZED_OPEN_IDS;
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("runs only the relay inbound for a configured relay adapter alone", async () => {
    process.env.OMC_RELAY = "1";
    mockConfigFile({ notifications: { enabled: true, adapters: { relay: { url: "https://connector.example" } } } });
    const { getReplyConfig, getReplyListenerConfig } = await import("../config.js");
    expect(getReplyConfig()).toBeNull();
    expect(getReplyListenerConfig()).toMatchObject({ relayOnly: true, routes: [] });
  });

  it("with telegram and relay and reply.enabled false, the daemon keeps no telegram token and polls no other platform", async () => {
    process.env.OMC_RELAY = "1";
    mockConfigFile({
      notifications: {
        enabled: true,
        telegram: { enabled: true, botToken: ["123", "abc"].join(":"), chatId: "42" },
        adapters: { relay: { url: "https://connector.example" } },
        reply: { enabled: false },
      },
    });
    const { getReplyConfig, getReplyListenerConfig } = await import("../config.js");
    expect(getReplyConfig()).toBeNull();
    const daemon = getReplyListenerConfig();
    expect(daemon).toMatchObject({ relayOnly: true, routes: [] });
    expect(daemon?.telegramBotToken).toBeUndefined();
    expect(daemon?.telegramChatId).toBeUndefined();
    expect(daemon?.x).toBeUndefined();
  });

  it("with telegram and relay and no reply.enabled, the daemon keeps no telegram token and polls no other platform", async () => {
    process.env.OMC_RELAY = "1";
    mockConfigFile({
      notifications: {
        enabled: true,
        telegram: { enabled: true, botToken: ["123", "abc"].join(":"), chatId: "42" },
        adapters: { relay: { url: "https://connector.example" } },
      },
    });
    const { getReplyConfig, getReplyListenerConfig } = await import("../config.js");
    expect(getReplyConfig()).toBeNull();
    const daemon = getReplyListenerConfig();
    expect(daemon).toMatchObject({ relayOnly: true, routes: [] });
    expect(daemon?.telegramBotToken).toBeUndefined();
    expect(daemon?.telegramChatId).toBeUndefined();
  });

  it("with relay and reply.enabled true, the daemon runs the full reply config", async () => {
    process.env.OMC_RELAY = "1";
    mockConfigFile({
      notifications: {
        enabled: true,
        adapters: { relay: { url: "https://connector.example" } },
        reply: { enabled: true },
      },
    });
    const { getReplyConfig, getReplyListenerConfig } = await import("../config.js");
    expect(getReplyConfig()).toMatchObject({ enabled: true });
    expect(getReplyListenerConfig()).toMatchObject({ enabled: true });
    expect(getReplyListenerConfig()?.relayOnly).toBeUndefined();
  });

  it("keeps reply listening off for a relay adapter without OMC_RELAY=1", async () => {
    mockConfigFile({ notifications: { enabled: true, adapters: { relay: { url: "https://connector.example" } } } });
    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()).toBeNull();
  });

  it("lets OMC_REPLY_ENABLED=false switch off reply listening and the relay inbound for a configured relay", async () => {
    process.env.OMC_RELAY = "1";
    process.env.OMC_REPLY_ENABLED = "false";
    mockConfigFile({ notifications: { enabled: true, adapters: { relay: { url: "https://connector.example" } } } });
    const { getReplyConfig, getReplyListenerConfig } = await import("../config.js");
    expect(getReplyConfig()).toBeNull();
    expect(getReplyListenerConfig()).toBeNull();
  });

  it("starts reply config when only a chat adapter that takes input is switched on", async () => {
    mockConfigFile({ notifications: { enabled: true, reply: { enabled: true } } });
    process.env.OMC_NTFY = "1";

    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()).not.toBeNull();
  });

  it("does not start reply config for an active adapter that takes no input", async () => {
    mockConfigFile({ notifications: { enabled: true, reply: { enabled: true } } });
    const { registerPlatform } = await import("../platforms/registry.js");
    registerPlatform({
      id: "send-only-probe",
      send: async () => ({ platform: "send-only-probe", success: true }),
    });
    process.env.OMC_SEND_ONLY_PROBE = "1";

    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()).toBeNull();
  });

  it("enables reply config when reply-capable platform exists only at event level", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        events: {
          "ask-user-question": {
            telegram: {
              enabled: true,
              botToken: "tg-token-event",
              chatId: "tg-chat-event",
            },
          },
        },
        reply: {
          enabled: true,
          rateLimitPerMinute: 12,
        },
      },
    });

    const {
      getReplyConfig,
      getNotificationConfig,
      getReplyListenerPlatformConfig,
    } = await import("../config.js");

    const replyConfig = getReplyConfig();
    expect(replyConfig).not.toBeNull();
    expect(replyConfig?.rateLimitPerMinute).toBe(12);

    const notifConfig = getNotificationConfig();
    const runtime = getReplyListenerPlatformConfig(notifConfig);
    expect(runtime.telegramBotToken).toBe("tg-token-event");
    expect(runtime.telegramChatId).toBe("tg-chat-event");
  });

  it("still starts the reply listener from the legacy events.session-stop key", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        events: {
          "session-stop": {
            telegram: {
              enabled: true,
              botToken: "tg-token-legacy",
              chatId: "tg-chat-legacy",
            },
          },
        },
        reply: {
          enabled: true,
        },
      },
    });

    const { getNotificationConfig, getReplyListenerPlatformConfig } = await import("../config.js");

    const runtime = getReplyListenerPlatformConfig(getNotificationConfig());
    expect(runtime.telegramBotToken).toBe("tg-token-legacy");
    expect(runtime.telegramChatId).toBe("tg-chat-legacy");
  });

  it("keeps the legacy Telegram callback when only the ntfy adapter is switched on", async () => {
    mockConfigFile({
      stopHookCallbacks: { telegram: { enabled: true, botToken: "tg-token-legacy", chatId: "tg-chat-legacy" } },
    });
    process.env.OMC_NTFY = "1";

    const { getNotificationConfig, getReplyListenerPlatformConfig } = await import("../config.js");
    const runtime = getReplyListenerPlatformConfig(getNotificationConfig());
    expect(runtime.telegramBotToken).toBe("tg-token-legacy");
    expect(runtime.telegramChatId).toBe("tg-chat-legacy");
  });

  it("uses the env Telegram platform, and the legacy callback is not read, when ntfy is switched on too", async () => {
    mockConfigFile({
      stopHookCallbacks: { telegram: { enabled: true, botToken: "tg-token-legacy", chatId: "tg-chat-legacy" } },
    });
    process.env.OMC_NTFY = "1";
    process.env.OMC_TELEGRAM = "1";
    process.env.OMC_TELEGRAM_BOT_TOKEN = "tg-token-env";
    process.env.OMC_TELEGRAM_CHAT_ID = "tg-chat-env";

    const { getNotificationConfig, getReplyListenerPlatformConfig } = await import("../config.js");
    const runtime = getReplyListenerPlatformConfig(getNotificationConfig());
    expect(runtime.telegramBotToken).toBe("tg-token-env");
    expect(runtime.telegramChatId).toBe("tg-chat-env");
  });

  it("returns null when reply is enabled but no reply-capable platform is configured", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        discord: {
          enabled: true,
          webhookUrl: "https://discord.com/api/webhooks/abc/123",
        },
        reply: {
          enabled: true,
        },
      },
    });

    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()).toBeNull();
  });

  it("starts reply config for an inbound chat adapter switched on alone", async () => {
    mockConfigFile(null);
    process.env.OMC_NTFY = "1";
    process.env.OMC_NTFY_TOPIC = "omc-topic";
    process.env.OMC_REPLY_ENABLED = "true";

    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()).not.toBeNull();
  });

  it("starts the reply side for Teams alone, on the OMC_TEAMS switch", async () => {
    delete process.env.OMC_WHATSAPP_CLOUD;
    process.env.OMC_TEAMS = "1";
    mockConfigFile({ notifications: { enabled: true, reply: { enabled: true } } });

    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()).not.toBeNull();
  });

  it("starts the reply side for WhatsApp Cloud alone, on the OMC_WHATSAPP_CLOUD switch", async () => {
    delete process.env.OMC_TEAMS;
    process.env.OMC_WHATSAPP_CLOUD = "1";
    mockConfigFile({ notifications: { enabled: true, reply: { enabled: true } } });

    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()).not.toBeNull();
  });

  it("stays off for Teams and WhatsApp Cloud switches that are not exactly 1", async () => {
    process.env.OMC_TEAMS = "0";
    process.env.OMC_WHATSAPP_CLOUD = "true";
    mockConfigFile({ notifications: { enabled: true, reply: { enabled: true } } });

    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()).toBeNull();
  });

  it("warns when discord-bot is enabled but authorizedDiscordUserIds is empty", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    mockConfigFile({
      notifications: {
        enabled: true,
        "discord-bot": {
          enabled: true,
          botToken: "discord-token",
          channelId: "discord-channel",
        },
        reply: {
          enabled: true,
        },
      },
    });

    const { getReplyConfig } = await import("../config.js");
    const replyConfig = getReplyConfig();

    expect(replyConfig).not.toBeNull();
    expect(replyConfig?.authorizedDiscordUserIds).toEqual([]);
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it.each(["0", "-5", "1e3", "12abc", "3.9", " "])(
    "ignores a non-positive or malformed OMC_REPLY_POLL_INTERVAL_MS=%s",
    async (value) => {
      // pollIntervalMs feeds setTimeout: 0 and negatives poll in a tight loop, and
      // parseInt would read "1e3" as 1ms rather than 1000ms.
      process.env.OMC_REPLY_POLL_INTERVAL_MS = value;
      mockConfigFile({
        notifications: {
          enabled: true,
          "discord-bot": { enabled: true, botToken: "t", channelId: "c" },
          reply: { enabled: true, authorizedDiscordUserIds: [VALID_DISCORD_USER_ID] },
        },
      });
      const { getReplyConfig } = await import("../config.js");
      expect(getReplyConfig()?.pollIntervalMs).toBe(3000);
    },
  );

  it.each(["0", "-1", "1e3", "12abc"])(
    "ignores a non-positive or malformed OMC_REPLY_RATE_LIMIT=%s",
    async (value) => {
      // rateLimitPerMinute feeds `timestamps.length >= maxPerMinute`, so 0 is always
      // true and would silently drop every reply.
      process.env.OMC_REPLY_RATE_LIMIT = value;
      mockConfigFile({
        notifications: {
          enabled: true,
          "discord-bot": { enabled: true, botToken: "t", channelId: "c" },
          reply: { enabled: true, authorizedDiscordUserIds: [VALID_DISCORD_USER_ID] },
        },
      });
      const { getReplyConfig } = await import("../config.js");
      expect(getReplyConfig()?.rateLimitPerMinute).toBe(10);
    },
  );

  it("ignores non-positive reply values coming from the config file", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        "discord-bot": { enabled: true, botToken: "t", channelId: "c" },
        reply: {
          enabled: true,
          authorizedDiscordUserIds: [VALID_DISCORD_USER_ID],
          pollIntervalMs: 0,
          rateLimitPerMinute: 0,
        },
      },
    });
    const { getReplyConfig } = await import("../config.js");
    const replyConfig = getReplyConfig();
    expect(replyConfig?.pollIntervalMs).toBe(3000);
    expect(replyConfig?.rateLimitPerMinute).toBe(10);
  });

  it("applies environment overrides for reply settings and discord user IDs", async () => {
    process.env.OMC_REPLY_POLL_INTERVAL_MS = "5000";
    process.env.OMC_REPLY_RATE_LIMIT = "20";
    process.env.OMC_REPLY_INCLUDE_PREFIX = "false";
    process.env.OMC_REPLY_DISCORD_USER_IDS = `${VALID_DISCORD_USER_ID},invalid-id`;

    mockConfigFile({
      notifications: {
        enabled: true,
        "discord-bot": {
          enabled: true,
          botToken: "discord-token",
          channelId: "discord-channel",
        },
        reply: {
          enabled: true,
          pollIntervalMs: 1000,
          rateLimitPerMinute: 5,
          includePrefix: true,
          authorizedDiscordUserIds: ["999999999999999999"],
        },
      },
    });

    const { getReplyConfig } = await import("../config.js");
    const replyConfig = getReplyConfig();

    expect(replyConfig).not.toBeNull();
    expect(replyConfig?.pollIntervalMs).toBe(5000);
    expect(replyConfig?.rateLimitPerMinute).toBe(20);
    expect(replyConfig?.includePrefix).toBe(false);
    expect(replyConfig?.authorizedDiscordUserIds).toEqual([
      VALID_DISCORD_USER_ID,
    ]);
  });

  it("returns discordMention from top-level discord-bot config", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        "discord-bot": {
          enabled: true,
          botToken: "discord-token",
          channelId: "discord-channel",
          mention: "<@123456789012345678>",
        },
        reply: {
          enabled: true,
          authorizedDiscordUserIds: [VALID_DISCORD_USER_ID],
        },
      },
    });

    const { getNotificationConfig, getReplyListenerPlatformConfig } =
      await import("../config.js");
    const notifConfig = getNotificationConfig();
    const runtime = getReplyListenerPlatformConfig(notifConfig);

    expect(runtime.discordMention).toBe("<@123456789012345678>");
  });

  it("returns discordMention from env var OMC_DISCORD_MENTION", async () => {
    process.env.OMC_DISCORD_NOTIFIER_BOT_TOKEN = "env-token";
    process.env.OMC_DISCORD_NOTIFIER_CHANNEL = "env-channel";
    process.env.OMC_DISCORD_MENTION = "<@987654321098765432>";

    mockConfigFile(null);

    const { getNotificationConfig, getReplyListenerPlatformConfig } =
      await import("../config.js");
    const notifConfig = getNotificationConfig();
    const runtime = getReplyListenerPlatformConfig(notifConfig);

    expect(runtime.discordMention).toBe("<@987654321098765432>");
  });

  it("returns undefined discordMention when no mention is configured", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        "discord-bot": {
          enabled: true,
          botToken: "discord-token",
          channelId: "discord-channel",
        },
        reply: {
          enabled: true,
          authorizedDiscordUserIds: [VALID_DISCORD_USER_ID],
        },
      },
    });

    const { getNotificationConfig, getReplyListenerPlatformConfig } =
      await import("../config.js");
    const notifConfig = getNotificationConfig();
    const runtime = getReplyListenerPlatformConfig(notifConfig);

    expect(runtime.discordMention).toBeUndefined();
  });

  it("resolves discord credentials from event-level config and falls back to top-level tokens", async () => {
    mockConfigFile({
      notifications: {
        enabled: true,
        "discord-bot": {
          enabled: false,
          botToken: "top-level-token",
          channelId: "top-level-channel",
        },
        events: {
          "session-end": {
            "discord-bot": {
              enabled: true,
            },
          },
        },
        reply: {
          enabled: true,
          authorizedDiscordUserIds: [VALID_DISCORD_USER_ID],
        },
      },
    });

    const { getNotificationConfig, getReplyListenerPlatformConfig } = await import(
      "../config.js"
    );
    const notifConfig = getNotificationConfig();
    const runtime = getReplyListenerPlatformConfig(notifConfig);

    expect(runtime.discordBotToken).toBe("top-level-token");
    expect(runtime.discordChannelId).toBe("top-level-channel");
  });

  it("reads chat routes when OMC_REPLY_ROUTES=1", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    mockConfigFile({
      notifications: {
        enabled: true,
        events: {
          "ask-user-question": {
            telegram: { enabled: true, botToken: "tg-token", chatId: "tg-chat" },
          },
        },
        reply: {
          enabled: true,
          routes: [{ platform: "telegram", chat: "123", target: { pane: "%7" }, allowFrom: ["42"] }],
        },
      },
    });
    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()?.routes?.[0]).toMatchObject({ chat: "123", target: { pane: "%7" }, allowFrom: ["42"] });
  });

  it("keeps the reply listener on and disables only the routes when a route is invalid", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockConfigFile({
      notifications: {
        enabled: true,
        events: {
          "ask-user-question": {
            telegram: { enabled: true, botToken: "tg-token", chatId: "tg-chat" },
          },
        },
        reply: {
          enabled: true,
          routes: [{ platform: "telegram", chat: "123", target: { pane: "%7" } }],
        },
      },
    });
    const { getReplyConfig } = await import("../config.js");

    expect(getReplyConfig()).not.toBeNull();
    expect(getReplyConfig()?.routes).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Chat routes disabled"));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("telegram route needs allowFrom"));
  });

  it("keeps the reply listener on and disables only X when the X adapter config is invalid", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockConfigFile({
      notifications: {
        enabled: true,
        events: {
          "ask-user-question": {
            telegram: { enabled: true, botToken: "tg-token", chatId: "tg-chat" },
          },
        },
        reply: {
          enabled: true,
          x: { enabled: true, botUserId: "777", accessToken: "token", allowFrom: [] },
        },
      },
    });
    const { getReplyConfig } = await import("../config.js");

    expect(getReplyConfig()).not.toBeNull();
    expect(getReplyConfig()?.x).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("X reply listening disabled"));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("x adapter needs allowFrom"));
  });

  it("reads the X adapter config only when it is enabled", async () => {
    const x = { enabled: true, botUserId: "777", accessToken: "token", allowFrom: ["111"] };
    mockConfigFile({
      notifications: {
        enabled: true,
        events: {
          "ask-user-question": {
            telegram: { enabled: true, botToken: "tg-token", chatId: "tg-chat" },
          },
        },
        reply: { enabled: true, x },
      },
    });
    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()?.x).toMatchObject({ botUserId: "777", allowFrom: ["111"], dailyReadLimit: 100 });

    mockConfigFile({
      notifications: {
        enabled: true,
        events: {
          "ask-user-question": {
            telegram: { enabled: true, botToken: "tg-token", chatId: "tg-chat" },
          },
        },
        reply: { enabled: true, x: { ...x, enabled: false } },
      },
    });
    vi.resetModules();
    const { getReplyConfig: readOff } = await import("../config.js");
    expect(readOff()?.x).toBeUndefined();
  });

  it("does not read X when only the ntfy adapter is active", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.OMC_NTFY = "1";
    process.env.OMC_NTFY_TOPIC = "omc-topic";
    process.env.OMC_REPLY_ENABLED = "true";
    mockConfigFile({
      notifications: {
        enabled: true,
        reply: { enabled: true, x: { enabled: true, botUserId: "777", accessToken: "token", allowFrom: ["111"] } },
      },
    });
    const { getReplyConfig } = await import("../config.js");
    const config = getReplyConfig();
    expect(config).not.toBeNull();
    expect(config?.x).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("X reply adapter disabled"));
  });

  it("reads X next to a chat bot and the ntfy adapter", async () => {
    process.env.OMC_NTFY = "1";
    process.env.OMC_NTFY_TOPIC = "omc-topic";
    process.env.OMC_REPLY_ENABLED = "true";
    mockConfigFile({
      notifications: {
        enabled: true,
        telegram: { enabled: true, botToken: "123:abc", chatId: "999" },
        reply: { enabled: true, x: { enabled: true, botUserId: "777", accessToken: "token", allowFrom: ["111"] } },
      },
    });
    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()?.x).toMatchObject({ botUserId: "777", allowFrom: ["111"] });
  });

  it("reads rooms only while OMC_ROOM_EVENTS=1, and marks the route of a room message_tool", async () => {
    delete process.env.OMC_ROOM_EVENTS;
    process.env.OMC_REPLY_ROUTES = "1";
    const notifications = {
      enabled: true,
      events: {
        "ask-user-question": {
          telegram: { enabled: true, botToken: "tg-token", chatId: "tg-chat" },
        },
      },
      reply: {
        enabled: true,
        routes: [{ platform: "telegram", chat: "-100", target: { pane: "%7" }, allowFrom: ["42"] }],
        rooms: ["telegram:-100"],
      },
    };
    mockConfigFile({ notifications });
    const { getReplyConfig } = await import("../config.js");
    expect(getReplyConfig()?.rooms).toEqual([]);
    expect(getReplyConfig()?.routes?.[0].visibleReplies).toBe("auto");

    process.env.OMC_ROOM_EVENTS = "1";
    vi.resetModules();
    mockConfigFile({ notifications });
    const { getReplyConfig: readOn } = await import("../config.js");
    expect(readOn()?.rooms).toEqual(["telegram:-100"]);
    expect(readOn()?.routes?.[0].visibleReplies).toBe("message_tool");
  });

  it("warns when reply.x is enabled without a chat bot, and returns no reply config", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockConfigFile({
      notifications: {
        enabled: true,
        reply: { enabled: true, x: { enabled: true, botUserId: "777", accessToken: "token", allowFrom: ["111"] } },
      },
    });
    const { getReplyConfig } = await import("../config.js");

    expect(getReplyConfig()).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("X reply adapter disabled"));
  });

  // Each test imports a fresh config module (beforeEach resets the modules), so the once-per-process warning set starts empty.
  it("admits no Feishu sender from an authorizedOpenIds string, and warns once across two reads", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.OMC_FEISHU = "1";
    mockConfigFile({
      notifications: {
        enabled: true,
        feishu: { enabled: true, appId: "cli_test", appSecret: "secret_test", chatId: "oc_chat1", authorizedOpenIds: "ou_alice" },
      },
    });
    const { getNotificationConfig, getReplyListenerPlatformConfig, replyAccessSources } = await import("../config.js");
    const config = getNotificationConfig();

    expect(getReplyListenerPlatformConfig(config).authorizedFeishuOpenIds).toEqual([]);
    expect(getReplyListenerPlatformConfig(config).authorizedFeishuOpenIds).toEqual([]);
    expect(replyAccessSources(() => {}).filter((source) => source.platform === "feishu")).toEqual([]);
    expect(warningsContaining(warnSpy, "authorizedOpenIds of a Feishu notification block must be a JSON array")).toHaveLength(1);
  });

  const NON_ARRAY_LISTS: {
    name: string;
    block: Record<string, unknown>;
    reply: Record<string, unknown>;
    field: "authorizedDiscordUserIds" | "authorizedTelegramUserIds" | "authorizedSlackUserIds";
  }[] = [
    {
      name: "Discord",
      block: { "discord-bot": { enabled: true, botToken: "discord-token", channelId: "discord-channel" } },
      reply: { authorizedDiscordUserIds: VALID_DISCORD_USER_ID },
      field: "authorizedDiscordUserIds",
    },
    {
      name: "Telegram",
      block: { telegram: { enabled: true, botToken: "123456:ABC", chatId: "42" } },
      reply: { authorizedTelegramUserIds: "123456789" },
      field: "authorizedTelegramUserIds",
    },
    {
      name: "Slack",
      block: { "slack-bot": { enabled: true, appToken: "xapp-test", botToken: "xoxb-test", channelId: "CH1" } },
      reply: { authorizedSlackUserIds: "U12345678" },
      field: "authorizedSlackUserIds",
    },
  ];

  it.each(NON_ARRAY_LISTS)("admits no $name sender from a list that is not an array, and warns once across two reads", async ({ block, reply, field }) => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockConfigFile({ notifications: { enabled: true, ...block, reply: { enabled: true, ...reply } } });
    const { getReplyConfig } = await import("../config.js");

    expect(getReplyConfig()?.[field]).toEqual([]);
    expect(getReplyConfig()?.[field]).toEqual([]);
    expect(warningsContaining(warnSpy, `notifications.reply.${field} must be a JSON array`)).toHaveLength(1);
  });
});
