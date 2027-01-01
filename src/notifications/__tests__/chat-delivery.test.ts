import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getNotificationConfig } from "../config.js";
import { chatConfigFor, chatTarget } from "../chat-delivery.js";

const WEBHOOK_URL = "https://discord.example/api/webhooks/123/SECRET-TOKEN";

let configDir: string;

function writeConfig(raw: unknown): void {
  writeFileSync(join(configDir, ".omc-config.json"), JSON.stringify(raw));
}

function webhookHash(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 16);
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "omc-chat-delivery-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
  vi.stubEnv("OMC_NOTIFY_PROFILE", "");
  vi.stubEnv("OMC_TELEGRAM_BOT_TOKEN", "");
  vi.stubEnv("OMC_TELEGRAM_NOTIFIER_BOT_TOKEN", "");
  vi.stubEnv("OMC_TELEGRAM_CHAT_ID", "");
  vi.stubEnv("OMC_DISCORD_NOTIFIER_BOT_TOKEN", "");
  vi.stubEnv("OMC_DISCORD_NOTIFIER_CHANNEL", "");
  vi.stubEnv("OMC_DISCORD_WEBHOOK_URL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(configDir, { recursive: true, force: true });
});

describe("chatTarget", () => {
  it("names a Telegram chat by bot id and chat id, never by the token", () => {
    const target = chatTarget("telegram", { enabled: true, botToken: "123456:SECRET-TAIL", chatId: "-1001" });
    expect(target).toBe("123456:-1001");
    expect(target).not.toContain("SECRET");
  });

  it("names a Telegram chat whose id is a number in the config", () => {
    const config = { enabled: true, botToken: "123456:SECRET-TAIL", chatId: -1001 } as unknown as { enabled: true; botToken: string; chatId: string };
    expect(chatTarget("telegram", config)).toBe("123456:-1001");
  });

  it("returns undefined for a Telegram config without a token colon or a chat id", () => {
    expect(chatTarget("telegram", { enabled: true, botToken: "NOCOLON", chatId: "1" })).toBeUndefined();
    expect(chatTarget("telegram", { enabled: true, botToken: "123:x", chatId: "" })).toBeUndefined();
  });

  it("names a Discord or Slack webhook by the first 16 hex characters of the sha256 of its URL", () => {
    const discord = chatTarget("discord", { enabled: true, webhookUrl: WEBHOOK_URL });
    expect(discord).toBe(webhookHash(WEBHOOK_URL));
    expect(discord).toMatch(/^[0-9a-f]{16}$/);
    expect(discord).not.toContain("SECRET");

    const slackUrl = "https://hooks.slack.example/services/T1/B2/SECRET";
    const slack = chatTarget("slack", { enabled: true, webhookUrl: slackUrl });
    expect(slack).toBe(webhookHash(slackUrl));
    expect(slack).not.toContain("SECRET");
  });

  it("returns undefined for a webhook without a URL", () => {
    expect(chatTarget("discord", { enabled: true, webhookUrl: "" })).toBeUndefined();
  });

  it("names bot chats by channel id", () => {
    expect(chatTarget("discord-bot", { enabled: true, channelId: "555" })).toBe("555");
    expect(chatTarget("slack-bot", { enabled: true, channelId: "C42" })).toBe("C42");
    expect(chatTarget("discord-bot", { enabled: true })).toBeUndefined();
  });
});

describe("chatConfigFor", () => {
  it("returns undefined when there is no configuration", () => {
    expect(chatConfigFor("telegram", "123:1", "session-end")).toBeUndefined();
  });

  it("returns the enabled block of the event before another block with the same target", () => {
    writeConfig({
      notifications: {
        enabled: true,
        telegram: { enabled: true, botToken: "123:a", chatId: "1", parseMode: "Markdown" },
        events: {
          "session-end": { enabled: true, telegram: { enabled: true, botToken: "123:a", chatId: "1", parseMode: "HTML" } },
        },
      },
    });
    expect(chatConfigFor("telegram", "123:1", "session-end")).toMatchObject({ parseMode: "HTML" });
    expect(chatConfigFor("telegram", "123:1", "session-idle")).toMatchObject({ parseMode: "Markdown" });
  });

  it("finds the block of a named profile that is not the default", () => {
    writeConfig({
      notifications: { enabled: true, telegram: { enabled: true, botToken: "111:a", chatId: "1" } },
      notificationProfiles: {
        work: { enabled: true, "discord-bot": { enabled: true, botToken: "x", channelId: "555" } },
      },
    });
    expect(chatConfigFor("discord-bot", "555", "session-end")).toMatchObject({ channelId: "555" });
    expect(chatConfigFor("discord-bot", "999", "session-end")).toBeUndefined();
    expect(chatConfigFor("telegram", "111:1", "session-end")).toMatchObject({ chatId: "1" });
  });

  it("finds the Telegram block whose chat id is a number in the config", () => {
    writeConfig({
      notifications: { enabled: true, telegram: { enabled: true, botToken: "123:a", chatId: 1 } },
    });
    expect(chatConfigFor("telegram", "123:1", "session-end")).toMatchObject({ chatId: 1 });
  });

  it("finds the default notifications section while OMC_NOTIFY_PROFILE selects a profile", () => {
    vi.stubEnv("OMC_NOTIFY_PROFILE", "work");
    writeConfig({
      notifications: { enabled: true, telegram: { enabled: true, botToken: "111:a", chatId: "1" } },
      notificationProfiles: {
        work: { enabled: true, "discord-bot": { enabled: true, botToken: "x", channelId: "555" } },
      },
    });
    expect(chatConfigFor("telegram", "111:1", "session-end")).toMatchObject({ chatId: "1" });
    expect(chatConfigFor("discord-bot", "555", "session-end")).toMatchObject({ channelId: "555" });
  });

  it("keeps the selected profile as the regular notification config while the default section is also read", () => {
    vi.stubEnv("OMC_NOTIFY_PROFILE", "work");
    writeConfig({
      notifications: { enabled: true, telegram: { enabled: true, botToken: "111:a", chatId: "1" } },
      notificationProfiles: {
        work: { enabled: true, "discord-bot": { enabled: true, botToken: "x", channelId: "555" } },
      },
    });
    const config = getNotificationConfig();
    expect(config?.["discord-bot"]).toMatchObject({ channelId: "555" });
    expect(config?.telegram).toBeUndefined();
  });

  it("skips a block that is switched off", () => {
    writeConfig({
      notifications: { enabled: true, telegram: { enabled: false, botToken: "123:a", chatId: "1" } },
    });
    expect(chatConfigFor("telegram", "123:1", "session-end")).toBeUndefined();
  });

  it("matches a webhook by the hash of its URL", () => {
    writeConfig({
      notifications: { enabled: true, discord: { enabled: true, webhookUrl: WEBHOOK_URL } },
    });
    expect(chatConfigFor("discord", webhookHash(WEBHOOK_URL), "channel-block")).toMatchObject({ webhookUrl: WEBHOOK_URL });
    expect(chatConfigFor("discord", webhookHash("https://other.example/hook"), "channel-block")).toBeUndefined();
  });
});
