/**
 * Tests for platform activation gating in getEnabledPlatforms.
 *
 * Covers:
 * - Telegram requires OMC_TELEGRAM=1 to be included
 * - Discord and discord-bot require OMC_DISCORD=1 to be included
 * - Slack requires OMC_SLACK=1 to be included
 * - Webhook requires OMC_WEBHOOK=1 to be included
 * - Combined env vars enable all platforms
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildConfigFromEnv, getEnabledPlatforms, isEventEnabled } from '../config.js';
import type { NotificationConfig } from '../types.js';

/**
 * A full notification config with all platforms enabled.
 * Used as the base for gating tests.
 */
function makeFullConfig(): NotificationConfig {
  return {
    enabled: true,
    telegram: {
      enabled: true,
      botToken: 'test-bot-token',
      chatId: 'test-chat-id',
    },
    discord: {
      enabled: true,
      webhookUrl: 'https://discord.com/api/webhooks/test',
    },
    'discord-bot': {
      enabled: true,
      botToken: 'test-discord-bot-token',
      channelId: 'test-channel-id',
    },
    slack: {
      enabled: true,
      webhookUrl: 'https://hooks.slack.com/services/test',
    },
    webhook: {
      enabled: true,
      url: 'https://example.com/webhook',
    },
  };
}

describe('platform gating via getEnabledPlatforms', () => {
  beforeEach(() => {
    // Clear all platform gate env vars before each test
    vi.stubEnv('OMC_TELEGRAM', '');
    vi.stubEnv('OMC_DISCORD', '');
    vi.stubEnv('OMC_SLACK', '');
    vi.stubEnv('OMC_WEBHOOK', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // ---------------------------------------------------------------------------
  // Telegram gating
  // ---------------------------------------------------------------------------

  it('excludes telegram when OMC_TELEGRAM is not set', () => {
    vi.stubEnv('OMC_TELEGRAM', '');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).not.toContain('telegram');
  });

  it('includes telegram when OMC_TELEGRAM=1', () => {
    vi.stubEnv('OMC_TELEGRAM', '1');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).toContain('telegram');
  });

  // ---------------------------------------------------------------------------
  // Discord gating
  // ---------------------------------------------------------------------------

  it('excludes discord when OMC_DISCORD is not set', () => {
    vi.stubEnv('OMC_DISCORD', '');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).not.toContain('discord');
  });

  it('excludes discord-bot when OMC_DISCORD is not set', () => {
    vi.stubEnv('OMC_DISCORD', '');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).not.toContain('discord-bot');
  });

  it('includes discord when OMC_DISCORD=1', () => {
    vi.stubEnv('OMC_DISCORD', '1');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).toContain('discord');
  });

  it('includes discord-bot when OMC_DISCORD=1', () => {
    vi.stubEnv('OMC_DISCORD', '1');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).toContain('discord-bot');
  });

  // ---------------------------------------------------------------------------
  // Slack gating
  // ---------------------------------------------------------------------------

  it('excludes slack when OMC_SLACK is not set', () => {
    vi.stubEnv('OMC_SLACK', '');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).not.toContain('slack');
  });

  it('includes slack when OMC_SLACK=1', () => {
    vi.stubEnv('OMC_SLACK', '1');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).toContain('slack');
  });

  // ---------------------------------------------------------------------------
  // Webhook gating
  // ---------------------------------------------------------------------------

  it('excludes webhook when OMC_WEBHOOK is not set', () => {
    vi.stubEnv('OMC_WEBHOOK', '');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).not.toContain('webhook');
  });

  it('includes webhook when OMC_WEBHOOK=1', () => {
    vi.stubEnv('OMC_WEBHOOK', '1');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).toContain('webhook');
  });

  // ---------------------------------------------------------------------------
  // No platforms when no env vars set
  // ---------------------------------------------------------------------------

  it('returns empty array when no platform env vars are set', () => {
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // Combined: all gates open
  // ---------------------------------------------------------------------------

  it('includes all platforms when all env vars are set', () => {
    vi.stubEnv('OMC_TELEGRAM', '1');
    vi.stubEnv('OMC_DISCORD', '1');
    vi.stubEnv('OMC_SLACK', '1');
    vi.stubEnv('OMC_WEBHOOK', '1');
    const platforms = getEnabledPlatforms(makeFullConfig(), 'session-end');
    expect(platforms).toContain('telegram');
    expect(platforms).toContain('discord');
    expect(platforms).toContain('discord-bot');
    expect(platforms).toContain('slack');
    expect(platforms).toContain('webhook');
  });
});

describe('feishu gating for an event with no per-event override', () => {
  // The zero-config form from skills/configure-notifications: the switch and the credentials, no events block.
  beforeEach(() => {
    vi.stubEnv('OMC_FEISHU', '');
    vi.stubEnv('OMC_FEISHU_APP_ID', 'cli_test');
    vi.stubEnv('OMC_FEISHU_APP_SECRET', 'secret_test');
    vi.stubEnv('OMC_FEISHU_CHAT_ID', 'oc_chat1');
    vi.stubEnv('OMC_FEISHU_AUTHORIZED_OPEN_IDS', 'ou_alice');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('enables the event from an env-only config', () => {
    vi.stubEnv('OMC_FEISHU', '1');
    const config = buildConfigFromEnv();

    expect(config).not.toBeNull();
    expect(config?.events).toBeUndefined();
    expect(isEventEnabled(config as NotificationConfig, 'session-end')).toBe(true);
    expect(getEnabledPlatforms(config as NotificationConfig, 'session-end')).toContain('feishu');
  });

  it('enables the event from a file config whose only platform is a feishu block', () => {
    vi.stubEnv('OMC_FEISHU', '1');
    const config: NotificationConfig = {
      enabled: true,
      feishu: { enabled: true, appId: 'cli_test', appSecret: 'secret_test', chatId: 'oc_chat1' },
    };

    expect(isEventEnabled(config, 'session-end')).toBe(true);
  });

  it('stays disabled without OMC_FEISHU=1, even with the credentials and a feishu block present', () => {
    const config: NotificationConfig = {
      enabled: true,
      feishu: { enabled: true, appId: 'cli_test', appSecret: 'secret_test', chatId: 'oc_chat1' },
    };

    expect(isEventEnabled(config, 'session-end')).toBe(false);
    expect(getEnabledPlatforms(config, 'session-end')).not.toContain('feishu');
  });
});
