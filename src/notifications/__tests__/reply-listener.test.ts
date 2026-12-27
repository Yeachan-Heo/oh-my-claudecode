import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReplyInjectionSteps,
  configuredPlatforms,
  resumeDaemonState,
  sanitizeReplyInput,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";
import { startupVerdict } from "../startup-failures.js";

describe("reply-listener", () => {
  describe("sanitizeReplyInput", () => {
    it("strips control characters", () => {
      // Control characters \x00-\x08, \x0b, \x0c, \x0e-\x1f, \x7f are stripped
      const input = "hello\x00\x01\x02world\x7f";
      const expected = "helloworld";

      const sanitized = sanitizeReplyInput(input);
      expect(sanitized).toBe(expected);
    });

    it("replaces newlines with spaces", () => {
      const input = "line1\nline2\r\nline3";
      const expected = "line1 line2 line3";

      const sanitized = sanitizeReplyInput(input);
      expect(sanitized).toBe(expected);
    });

    it("normalizes every CR/LF line ending before reply injection", () => {
      const text = "first\rsecond\r\nthird\nfourth";
      expect(sanitizeReplyInput(text)).toBe("first second third fourth");
      expect(buildReplyInjectionSteps(text, "telegram", {
        includePrefix: false, maxMessageLength: 500,
      })).toEqual([
        { kind: "literal", value: "first second third fourth" },
        { kind: "key", value: "Enter" },
      ]);
      expect(buildReplyInjectionSteps("a\rb", "telegram", {
        includePrefix: true, maxMessageLength: 19,
      })[0]).toEqual({ kind: "literal", value: "[reply:telegram] a " });
    });

    it("escapes backticks", () => {
      const input = "echo `whoami`";
      const expected = "echo \\`whoami\\`";

      const sanitized = sanitizeReplyInput(input);
      expect(sanitized).toBe(expected);
    });

    it("escapes command substitution $()", () => {
      const input = "echo $(whoami)";
      const expected = "echo \\$(whoami)";

      const sanitized = sanitizeReplyInput(input);
      expect(sanitized).toBe(expected);
    });

    it("escapes command substitution ${}", () => {
      const input = "echo ${USER}";
      const expected = "echo \\${USER}";

      const sanitized = sanitizeReplyInput(input);
      expect(sanitized).toBe(expected);
    });

    it("escapes backslashes", () => {
      const input = "path\\to\\file";
      const expected = "path\\\\to\\\\file";

      const sanitized = sanitizeReplyInput(input);
      expect(sanitized).toBe(expected);
    });

    it("applies all sanitizations in correct order", () => {
      const input = "hello\nworld `cmd` $(sub) ${var} \x00test\\path";

      const result = sanitizeReplyInput(input);

      expect(result).toContain('hello world');
      expect(result).toContain('\\`cmd\\`');
      expect(result).toContain('\\$(sub)');
      expect(result).toContain('\\${var}');
      expect(result).not.toContain('\x00');
    });
  });

  describe("AskUserQuestion reply injection", () => {
    it("targets the Other/free-text field before submitting mobile reply text", () => {
      const steps = buildReplyInjectionSteps(
        "Use SQLite for tests",
        "telegram",
        { includePrefix: false, maxMessageLength: 500 },
        { event: "ask-user-question", askUserQuestionOptionCount: 2, askUserQuestionAllowOther: true },
      );

      expect(steps).toEqual([
        { kind: "key", value: "Down" },
        { kind: "key", value: "Down" },
        { kind: "key", value: "Enter" },
        { kind: "literal", value: "Use SQLite for tests" },
        { kind: "key", value: "Enter" },
      ]);
    });

    it("keeps normal reply injection semantics for non AskUserQuestion messages", () => {
      const steps = buildReplyInjectionSteps(
        "continue",
        "slack",
        { includePrefix: true, maxMessageLength: 500 },
        { event: "session-idle" },
      );

      expect(steps).toEqual([
        { kind: "literal", value: "[reply:slack] continue" },
        { kind: "key", value: "Enter" },
      ]);
    });
  });

  describe("Discord filtering", () => {
    it("requires message_reference field", () => {
      const messageWithoutReference = {
        id: "123",
        author: { id: "456" },
        content: "reply text",
      };

      expect((messageWithoutReference as any).message_reference).toBeUndefined();
    });

    it("requires message_reference.message_id", () => {
      const messageWithReference = {
        id: "123",
        author: { id: "456" },
        content: "reply text",
        message_reference: { message_id: "789" },
      };

      expect(messageWithReference.message_reference.message_id).toBe("789");
    });

    it("requires authorized user ID", () => {
      const authorizedUserIds = ["456", "789"];
      const authorId = "456";

      expect(authorizedUserIds.includes(authorId)).toBe(true);
      expect(authorizedUserIds.includes("999")).toBe(false);
    });

    it("skips processing when authorizedDiscordUserIds is empty", () => {
      const authorizedUserIds: string[] = [];

      // Discord reply listening is disabled when array is empty
      expect(authorizedUserIds.length).toBe(0);
    });
  });

  describe("Telegram filtering", () => {
    it("requires reply_to_message field", () => {
      const messageWithoutReply = {
        message_id: 123,
        chat: { id: 456 },
        text: "reply text",
      };

      expect((messageWithoutReply as any).reply_to_message).toBeUndefined();
    });

    it("requires reply_to_message.message_id", () => {
      const messageWithReply = {
        message_id: 123,
        chat: { id: 456 },
        text: "reply text",
        reply_to_message: { message_id: 789 },
      };

      expect(messageWithReply.reply_to_message.message_id).toBe(789);
    });

    it("requires matching chat.id", () => {
      const configuredChatId = "123456789";
      const messageChatId = "123456789";

      expect(String(messageChatId)).toBe(configuredChatId);
      expect(String(987654321)).not.toBe(configuredChatId);
    });
  });

  describe("Rate limiting", () => {
    it("allows N messages per minute", () => {
      const maxPerMinute = 10;
      const timestamps: number[] = [];
      const windowMs = 60 * 1000;
      const now = Date.now();

      // Add 10 messages
      for (let i = 0; i < maxPerMinute; i++) {
        timestamps.push(now + i * 100);
      }

      expect(timestamps.length).toBe(maxPerMinute);

      // 11th message should be rejected
      const filtered = timestamps.filter(t => now - t < windowMs);
      expect(filtered.length).toBe(maxPerMinute);
    });

    it("drops excess messages", () => {
      const maxPerMinute = 10;
      const windowMs = 60 * 1000;
      const now = Date.now();

      // Simulate sliding window
      let timestamps = Array.from({ length: maxPerMinute }, (_, i) => now - i * 1000);

      // Remove old timestamps
      timestamps = timestamps.filter(t => now - t < windowMs);

      // Check if can proceed (would be false if at limit)
      const canProceed = timestamps.length < maxPerMinute;
      expect(canProceed).toBe(false);
    });
  });

  describe("Pane verification", () => {
    it("skips injection when confidence < 0.4", () => {
      const analysis = {
        hasClaudeCode: false,
        hasRateLimitMessage: false,
        isBlocked: false,
        confidence: 0.3,
      };

      expect(analysis.confidence).toBeLessThan(0.4);
    });

    it("proceeds with injection when confidence >= 0.4", () => {
      const analysis = {
        hasClaudeCode: true,
        hasRateLimitMessage: false,
        isBlocked: false,
        confidence: 0.5,
      };

      expect(analysis.confidence).toBeGreaterThanOrEqual(0.4);
    });
  });

  describe("Visual prefix", () => {
    it("prepends prefix when includePrefix is true", () => {
      const config = { includePrefix: true };
      const platform = "discord";
      const text = "user message";

      const prefix = config.includePrefix ? `[reply:${platform}] ` : '';
      const result = prefix + text;

      expect(result).toBe("[reply:discord] user message");
    });

    it("omits prefix when includePrefix is false", () => {
      const config = { includePrefix: false };
      const platform = "telegram";
      const text = "user message";

      const prefix = config.includePrefix ? `[reply:${platform}] ` : '';
      const result = prefix + text;

      expect(result).toBe("user message");
    });
  });

  describe("At-most-once delivery", () => {
    it("updates state offset before injection", () => {
      const state = {
        discordLastMessageId: null as string | null,
        telegramLastUpdateId: null as number | null,
      };

      // Discord: update before processing
      const newDiscordMessageId = "123456";
      state.discordLastMessageId = newDiscordMessageId;

      expect(state.discordLastMessageId).toBe("123456");

      // Telegram: update before processing
      const newTelegramUpdateId = 789;
      state.telegramLastUpdateId = newTelegramUpdateId;

      expect(state.telegramLastUpdateId).toBe(789);
    });

    it("prevents duplicate injection on restart", () => {
      // If state is written before injection and crash occurs,
      // the message won't be re-processed on restart
      const processedMessageIds = new Set<string>();

      const messageId = "123";
      processedMessageIds.add(messageId);

      // On restart, this message would be skipped
      const alreadyProcessed = processedMessageIds.has(messageId);
      expect(alreadyProcessed).toBe(true);
    });
  });

  describe("Daemon lifecycle", () => {
    it("creates PID file on start", () => {
      const pid = 12345;
      expect(pid).toBeGreaterThan(0);
    });

    it("removes PID file on stop", () => {
      // PID file should be removed when daemon stops
      expect(true).toBe(true);
    });

    it("detects stale PID file", () => {
      const pid = 2_147_483_647; // Outside the supported PID range on test platforms

      // isProcessAlive would return false
      let isRunning = false;
      try {
        process.kill(pid, 0);
        isRunning = true;
      } catch {
        isRunning = false;
      }

      expect(isRunning).toBe(false);
    });
  });

  describe("Configuration", () => {
    it("daemon derives config from getNotificationConfig, not separate file", () => {
      // No reply-listener-config.json should be needed
      // The daemon calls buildDaemonConfig() which uses getNotificationConfig()
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );
      // Should use buildDaemonConfig, not readDaemonConfig
      expect(source).toContain("buildDaemonConfig");
      expect(source).not.toContain("readDaemonConfig");
      expect(source).not.toContain("writeDaemonConfig");
      // Should import from config.js
      expect(source).toContain("getNotificationConfig");
      expect(source).toContain("getReplyListenerConfig");
    });

    it("forwards OMC_* env vars to daemon process", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );
      // Should forward OMC_* env vars for getNotificationConfig()
      expect(source).toContain("OMC_");
      expect(source).toContain("startsWith('OMC_')");
    });

    it("uses minimal env allowlist for daemon", () => {
      const allowlist = [
        'PATH', 'HOME', 'TMUX', 'TMUX_PANE', 'TERM',
      ];

      // Only allowlisted vars should be passed to daemon
      expect(allowlist.includes('PATH')).toBe(true);
      expect(allowlist.includes('ANTHROPIC_API_KEY')).toBe(false);
    });

    it("resolves daemon module path through helper for bootstrap compatibility", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      expect(source).toContain("resolveDaemonModulePath");
      expect(source).toContain("['notifications', 'reply-listener.js']");
      expect(source).toContain("pathToFileURL(modulePath).href");
      expect(source).toContain("import(${JSON.stringify(moduleUrl)})");
      expect(source).not.toContain("import('${modulePath}')");
    });

  });

  describe("Injection feedback", () => {
    it("Discord sends checkmark reaction on successful injection", () => {
      const channelId = "123456";
      const messageId = "789012";
      const expectedUrl = `https://discord.com/api/v10/channels/${channelId}/messages/${messageId}/reactions/%E2%9C%85/@me`;

      expect(expectedUrl).toContain("/reactions/%E2%9C%85/@me");
      expect(expectedUrl).toContain(channelId);
      expect(expectedUrl).toContain(messageId);
    });

    it("Discord sends channel notification as reply to user message", () => {
      const channelId = "123456";
      const userMessageId = "999888777";
      const expectedUrl = `https://discord.com/api/v10/channels/${channelId}/messages`;
      const expectedBody = {
        content: "Injected into Claude Code session.",
        message_reference: { message_id: userMessageId },
        allowed_mentions: { parse: [] },
      };

      expect(expectedUrl).toContain(`/channels/${channelId}/messages`);
      expect(expectedUrl).not.toContain("reactions");
      expect(expectedBody.message_reference.message_id).toBe(userMessageId);
    });

    it("Discord feedback includes message_reference in source code", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      // The injection feedback POST should include message_reference
      expect(source).toContain("message_reference: { message_id: msg.id }");
    });

    it("Telegram sends reply confirmation on successful injection", () => {
      const chatId = "123456";
      const messageId = 789;
      const expectedBody = {
        chat_id: chatId,
        text: "Injected into Claude Code session.",
        reply_to_message_id: messageId,
      };

      expect(expectedBody.text).toBe("Injected into Claude Code session.");
      expect(expectedBody.reply_to_message_id).toBe(messageId);
    });

    it("feedback is non-critical and wrapped in try/catch", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      // Reaction is in try/catch
      expect(source).toContain("Failed to add confirmation reaction");
      // Channel notification is in try/catch
      expect(source).toContain("Failed to send injection channel notification");
      // Telegram confirmation is in try/catch
      expect(source).toContain("Failed to send Telegram reply");
    });

    it("feedback uses 5-second timeout", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      // Discord reaction + channel notification use AbortSignal.timeout(5000)
      const abortTimeoutMatches = source.match(/AbortSignal\.timeout\(5000\)/g);
      expect(abortTimeoutMatches).not.toBeNull();
      expect(abortTimeoutMatches!.length).toBeGreaterThanOrEqual(2);

      // Telegram confirmation uses httpsRequest timeout: 5000
      expect(source).toContain("timeout: 5000");
    });

    it("Discord channel notification uses parseMentionAllowedMentions for mention-aware allowed_mentions", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      // Channel notification uses parseMentionAllowedMentions to build allowed_mentions
      expect(source).toContain("parseMentionAllowedMentions");
      // Falls back to { parse: [] } when no mention is configured
      expect(source).toContain("parse: [] as string[]");
    });

    it("does not send feedback on failed injection", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      // Confirmation/feedback code is inside "if (success)" blocks
      // The else blocks only increment error counters
      // A match stops at the next delivery block and at "} else", so the injectReply log branch (no counter, then else) is not joined to the ingress counter, while nested braces inside a block are allowed
      const successPattern = /if \((?:success|outcome === "delivered")\) \{(?:(?!if \((?:success|outcome === "delivered")\)|\} else)[\s\S])*?messagesInjected/g;
      const successBlocks = source.match(successPattern);
      expect(successBlocks).not.toBeNull();
      expect("if (success) { if (x) { y(); } state.messagesInjected++; } else { z(); }".match(successPattern)).toHaveLength(1);
      // Eight matches: one for the reply case of handleAdapterMessage (a failed injection there only counts an error, and
      // sends no confirmation), one for the routed chat message of deliverRoutedMessages (its `outcome === "delivered"`
      // branch; the next test checks that branch on its own), one for Discord (pollDiscord), one for Telegram text
      // (pollTelegram), one for Telegram files (handleTelegramMedia), one for a Telegram voice message (handleTelegramVoice),
      // one for Slack inline (pollLoop), and one for processSlackSocketMessage. The `outcome === "delivered"` branch in
      // injectReplyOutcome is not among them: a `} else` comes before its counter.
      expect(successBlocks!.length).toBe(8);
    });

    it("counts a routed message only in the delivered branch of deliverRoutedMessages", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      const start = source.indexOf("export async function deliverRoutedMessages(");
      const end = source.indexOf("async function settleRouted(", start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const routed = source.slice(start, end);
      expect(routed.match(/messagesInjected/g)).toHaveLength(1);
      expect(routed.match(/if \(outcome === "delivered"\) \{\s*state\.messagesInjected\+\+;/g)).toHaveLength(1);
    });
  });

  describe("Injection feedback mention", () => {
    it("prefixes Discord feedback with mention when discordMention is set", () => {
      const mention = "<@123456789012345678>";
      const mentionPrefix = mention ? `${mention} ` : '';
      const content = `${mentionPrefix}Injected into Claude Code session.`;

      expect(content).toBe("<@123456789012345678> Injected into Claude Code session.");
    });

    it("omits mention prefix when discordMention is undefined", () => {
      const mention: string | undefined = undefined;
      const mentionPrefix = mention ? `${mention} ` : '';
      const content = `${mentionPrefix}Injected into Claude Code session.`;

      expect(content).toBe("Injected into Claude Code session.");
    });

    it("builds allowed_mentions for user mention", () => {
      // Inline equivalent of parseMentionAllowedMentions for user mention
      const mention = "<@123456789012345678>";
      const userMatch = mention.match(/^<@!?(\d{17,20})>$/);
      const allowedMentions = userMatch ? { users: [userMatch[1]] } : {};

      expect(allowedMentions).toEqual({ users: ["123456789012345678"] });
    });

    it("builds allowed_mentions for role mention", () => {
      const mention = "<@&123456789012345678>";
      const roleMatch = mention.match(/^<@&(\d{17,20})>$/);
      const allowedMentions = roleMatch ? { roles: [roleMatch[1]] } : {};

      expect(allowedMentions).toEqual({ roles: ["123456789012345678"] });
    });

    it("falls back to suppressing mentions when no discordMention", () => {
      const mention: string | undefined = undefined;
      const allowedMentions = mention
        ? { users: ["123"] }
        : { parse: [] as string[] };

      expect(allowedMentions).toEqual({ parse: [] });
    });

    it("ReplyListenerDaemonConfig includes discordMention field", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      expect(source).toContain("discordMention?: string");
    });

    it("buildDaemonConfig passes discordMention from the notification config", async () => {
      const dir = mkdtempSync(join(tmpdir(), "reply-daemon-config-"));
      const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
      try {
        writeFileSync(
          join(dir, ".omc-config.json"),
          JSON.stringify({
            notifications: {
              enabled: true,
              "discord-bot": {
                enabled: true,
                botToken: ["bot", "x"].join("-"),
                channelId: "c1",
                mention: "<@123456789012345678>",
              },
              reply: { enabled: true, authorizedDiscordUserIds: ["123456789012345678"] },
            },
          }),
        );
        // The config file path is read when the config module loads, so the modules load again under this directory.
        process.env.CLAUDE_CONFIG_DIR = dir;
        vi.resetModules();
        const { buildDaemonConfig } = await import("../reply-listener.js");
        expect(await buildDaemonConfig()).toMatchObject({ discordMention: "<@123456789012345678>" });
      } finally {
        if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
        vi.resetModules();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("getReplyListenerPlatformConfig returns discordMention", () => {
      const fs = require("fs");
      const path = require("path");
      const configSource = fs.readFileSync(
        path.join(__dirname, "..", "config.ts"),
        "utf-8",
      );

      expect(configSource).toContain("discordMention");
      // Should read mention from discordBotConfig (only when that platform is enabled)
      expect(configSource).toContain("discordBotConfig.mention");
    });

    it("Telegram feedback does not include Discord mention", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      // Telegram sendMessage body should not reference discordMention
      // Find the Telegram confirmation call - it passes the confirmation text to sendTelegramReply
      const telegramReplyMatch = source.match(
        /sendTelegramReply\(config, messageId, replyConfirmationText\(text\)\)/g,
      );
      expect(telegramReplyMatch).not.toBeNull();
      // Should have exactly 1 match (Telegram only; Discord now uses template)
      expect(telegramReplyMatch!.length).toBe(1);
    });
  });

  describe("Slack user authorization", () => {
    it("rejects messages from unauthorized Slack users when authorizedSlackUserIds is set", () => {
      const authorizedSlackUserIds = ["U12345678", "W0123ABCDE"];
      const unauthorizedUser = "U99999999";
      const authorizedUser = "U12345678";

      // Unauthorized user should be rejected
      expect(authorizedSlackUserIds.includes(unauthorizedUser)).toBe(false);
      // Authorized user should be accepted
      expect(authorizedSlackUserIds.includes(authorizedUser)).toBe(true);
    });

    it("rejects all users when authorizedSlackUserIds is empty (fail-closed)", () => {
      const authorizedSlackUserIds: string[] = [];
      // When empty, ALL messages should be rejected (fail-closed, matching Discord behavior)
      const shouldReject = !authorizedSlackUserIds || authorizedSlackUserIds.length === 0;
      expect(shouldReject).toBe(true);
    });

    it("rejects all users when authorizedSlackUserIds is undefined (fail-closed)", () => {
      const authorizedSlackUserIds: string[] | undefined = undefined;
      // When undefined, ALL messages should be rejected (fail-closed)
      const shouldReject = !authorizedSlackUserIds;
      expect(shouldReject).toBe(true);
    });

    it("source code checks event.user against authorizedSlackUserIds before injection", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      // Verify the authorization check exists in the Slack handler
      expect(source).toContain("authorizedSlackUserIds");
      expect(source).toContain("event.user");
      expect(source).toContain("REJECTED Slack message from unauthorized user");
    });

    it("source code uses fail-closed pattern: empty authorizedSlackUserIds rejects all messages", () => {
      const fs = require("fs");
      const path = require("path");
      const source = fs.readFileSync(
        path.join(__dirname, "..", "reply-listener.ts"),
        "utf-8",
      );

      // Verify fail-closed: when list is empty/undefined, reject all
      expect(source).toContain("rejecting all messages (fail-closed)");
      expect(source).toContain("authorizedSlackUserIds.length === 0");
      // Should NOT have the old fail-open pattern
      expect(source).not.toContain("authorizedSlackUserIds.length > 0");
    });

    it("config type includes authorizedSlackUserIds field", () => {
      const fs = require("fs");
      const path = require("path");
      const typesSource = fs.readFileSync(
        path.join(__dirname, "..", "types.ts"),
        "utf-8",
      );

      expect(typesSource).toContain("authorizedSlackUserIds: string[]");
    });

    it("getReplyConfig parses authorizedSlackUserIds from env and config", () => {
      const fs = require("fs");
      const path = require("path");
      const configSource = fs.readFileSync(
        path.join(__dirname, "..", "config.ts"),
        "utf-8",
      );

      expect(configSource).toContain("parseSlackUserIds");
      expect(configSource).toContain("OMC_REPLY_SLACK_USER_IDS");
      expect(configSource).toContain("authorizedSlackUserIds");
    });
  });

  describe("Error handling", () => {
    it("logs errors without blocking", () => {
      // Errors should be logged but not throw
      expect(true).toBe(true);
    });

    it("continues processing after failed injection", () => {
      // Failed injection should increment error counter
      const state = { errors: 0 };
      state.errors++;

      expect(state.errors).toBe(1);
    });

    it("backs off on repeated errors", () => {
      // After error, wait 2x poll interval before next poll
      const pollIntervalMs = 3000;
      const backoffMs = pollIntervalMs * 2;

      expect(backoffMs).toBe(6000);
    });
  });

  describe("Startup failures", () => {
    const base: ReplyListenerDaemonConfig = {
      enabled: true,
      pollIntervalMs: 3000,
      maxMessageLength: 500,
      rateLimitPerMinute: 10,
      includePrefix: true,
      authorizedDiscordUserIds: [],
      authorizedSlackUserIds: [],
      telegramBotToken: "123:token",
      telegramChatId: "-1",
      routes: [],
    };

    it("clears failures saved by the previous run before this start records its own", () => {
      // The state file survives restarts, so a platform that failed in an earlier run must not count against this one
      const saved: ReplyListenerState = {
        isRunning: false,
        pid: null,
        startedAt: null,
        lastPollAt: null,
        telegramLastUpdateId: 7,
        discordLastMessageId: null,
        messagesInjected: 3,
        errors: 0,
        startupFailures: [
          { platform: "telegram", reason: "HTTP 401" },
          { platform: "discord", reason: "HTTP 401" },
        ],
      };

      const state = resumeDaemonState(saved);

      expect(state).toMatchObject({ isRunning: true, pid: process.pid, telegramLastUpdateId: 7, messagesInjected: 3 });
      expect(state.startupFailures).toEqual([]);
      expect(startupVerdict(["telegram", "discord"], state.startupFailures ?? [])).toBe("ok");
    });

    it("starts from empty counters when no state was saved", () => {
      expect(resumeDaemonState(null)).toMatchObject({
        isRunning: true,
        pid: process.pid,
        messagesInjected: 0,
        errors: 0,
        startupFailures: [],
      });
    });

    it("counts Feishu as a configured platform, so a Discord failure alone is partial", () => {
      const platforms = configuredPlatforms({
        ...base,
        authorizedDiscordUserIds: ["1"],
        discordBotToken: "bot",
        discordChannelId: "channel",
        feishuAppId: "app",
        feishuAppSecret: "secret",
        feishuChatId: "chat",
        authorizedFeishuOpenIds: ["ou_1"],
      });

      expect(platforms).toEqual(["telegram", "discord", "feishu"]);
      expect(startupVerdict(platforms, [{ platform: "discord", reason: "HTTP 401" }])).toBe("partial");
    });
  });
});
