import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelCommand } from '../commands/channel.js';
import { ingressQueuePath } from '../../notifications/channel-state.js';
import { openIngressQueue } from '../../notifications/ingress-queue.js';

// The status command reads the daemon and the probes; both are stubbed so the tests need no daemon and no network.
const status = vi.hoisted(() => ({
  daemon: null as unknown,
  probes: {} as Record<string, unknown>,
  // Telegram and Discord are configured; the tokens are fake and nothing is sent.
  config: {
    pollIntervalMs: 3000,
    telegramBotToken: 't',
    telegramChatId: 'c',
    discordBotToken: 'd',
    discordChannelId: 'c',
    authorizedDiscordUserIds: ['u'],
  } as Record<string, unknown> | null,
}));

vi.mock('../../notifications/reply-listener.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../notifications/reply-listener.js')>()),
  getReplyListenerStatus: () => ({ success: true, message: '', state: status.daemon }),
  buildDaemonConfig: async () => status.config,
}));

vi.mock('../../notifications/channel-probe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../notifications/channel-probe.js')>()),
  probePlatforms: async () => status.probes,
}));

/** Queues one reply per id and fails it five times, so each row ends up dead. */
function seedDeadRows(texts: string[]): number[] {
  const queue = openIngressQueue(ingressQueuePath());
  const ids = texts.map((text) => {
    const id = queue.enqueue('telegram', { paneId: '%1', text }, 0);
    for (let attempt = 0; attempt < 5; attempt++) queue.markFailed(id, 'pane empty', 0);
    return id;
  });
  queue.close();
  return ids;
}

describe('omc channel dead-letters', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-channel-ops-'));
    for (const key of ['OMC_HOME', 'OMC_CHANNELS_OPS']) saved[key] = process.env[key];
    process.env.OMC_HOME = dir;
    process.env.OMC_CHANNELS_OPS = '1';
    process.exitCode = undefined;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('refuses unless OMC_CHANNELS_OPS=1', async () => {
    delete process.env.OMC_CHANNELS_OPS;
    await channelCommand().parseAsync(['dead-letters', 'list', '--json'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OMC_CHANNELS_OPS=1'));
  });

  it('lists the dead rows as JSON without the reply text', async () => {
    seedDeadRows(['first secret reply', 'second secret reply']);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await channelCommand().parseAsync(['dead-letters', 'list', '--json'], { from: 'user' });

    const rows = JSON.parse(String(log.mock.calls[0][0])) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ platform: 'telegram', attempts: 5, lastError: 'pane empty' });
    expect(JSON.stringify(rows)).not.toContain('secret reply');
  });

  it('resubmits a dead row, which then leaves the dead list', async () => {
    const [first, second] = seedDeadRows(['one', 'two']);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await channelCommand().parseAsync(['dead-letters', 'resubmit', String(first)], { from: 'user' });
    expect(process.exitCode ?? 0).toBe(0);

    await channelCommand().parseAsync(['dead-letters', 'list', '--json'], { from: 'user' });
    const last = log.mock.calls[log.mock.calls.length - 1];
    const rows = JSON.parse(String(last[0])) as Array<{ id: number }>;
    expect(rows.map((row) => row.id)).toEqual([second]);
  });

  it('exits with 1 when the id is not a dead row', async () => {
    seedDeadRows(['one']);
    await channelCommand().parseAsync(['dead-letters', 'resubmit', '999'], { from: 'user' });
    expect(process.exitCode).toBe(1);
  });
});

describe('omc channel status', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-channel-status-'));
    for (const key of ['OMC_HOME', 'OMC_CHANNELS_OPS']) saved[key] = process.env[key];
    process.env.OMC_HOME = dir;
    process.env.OMC_CHANNELS_OPS = '1';
    process.exitCode = undefined;
    status.daemon = null;
    status.probes = {};
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('refuses unless OMC_CHANNELS_OPS=1', async () => {
    delete process.env.OMC_CHANNELS_OPS;
    await channelCommand().parseAsync(['status', '--json'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OMC_CHANNELS_OPS=1'));
  });

  it('reports a stopped daemon with the queue counts and the startup failures as JSON', async () => {
    const queue = openIngressQueue(ingressQueuePath());
    queue.enqueue('telegram', { paneId: '%1', text: 'waiting' }, 0);
    queue.close();
    seedDeadRows(['one', 'two']);
    status.daemon = {
      isRunning: false,
      pid: null,
      lastPollAt: null,
      messagesInjected: 4,
      errors: 1,
      lastError: null,
      startupFailures: [{ platform: 'discord', reason: 'HTTP 401' }],
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await channelCommand().parseAsync(['status', '--json'], { from: 'user' });

    const report = JSON.parse(String(log.mock.calls[0][0])) as Record<string, unknown>;
    expect(report).toMatchObject({
      daemon: { running: false, pid: null, messagesInjected: 4, errors: 1 },
      queue: { pending: 1, done: 0, dead: 2 },
      startupFailures: [{ platform: 'discord', reason: 'HTTP 401' }],
      partial: true,
      liveness: null,
    });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('is not partial when the only startup failure is of a platform that is not configured', async () => {
    status.config = { pollIntervalMs: 3000 };
    status.daemon = {
      isRunning: false,
      pid: null,
      lastPollAt: null,
      messagesInjected: 0,
      errors: 0,
      lastError: null,
      startupFailures: [{ platform: 'discord', reason: 'HTTP 401' }],
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await channelCommand().parseAsync(['status', '--json'], { from: 'user' });

    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({ startupVerdict: 'unconfigured', partial: false });
  });

  it('is not partial when every configured platform failed at startup', async () => {
    status.config = { pollIntervalMs: 3000, discordBotToken: 'd', discordChannelId: 'c', authorizedDiscordUserIds: ['u'] };
    status.daemon = {
      isRunning: false,
      pid: null,
      lastPollAt: null,
      messagesInjected: 0,
      errors: 0,
      lastError: null,
      startupFailures: [{ platform: 'discord', reason: 'HTTP 401' }],
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await channelCommand().parseAsync(['status', '--json'], { from: 'user' });

    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({ startupVerdict: 'all-failed', partial: false });
  });

  it('prints the refusals in text mode when every configured platform failed', async () => {
    status.config = { pollIntervalMs: 3000, discordBotToken: 'd', discordChannelId: 'c', authorizedDiscordUserIds: ['u'] };
    status.daemon = {
      isRunning: false,
      pid: null,
      lastPollAt: null,
      messagesInjected: 0,
      errors: 0,
      lastError: null,
      startupFailures: [{ platform: 'discord', reason: 'HTTP 401' }],
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await channelCommand().parseAsync(['status'], { from: 'user' });

    expect(log).toHaveBeenCalledWith('all-failed: discord refused at startup');
  });

  it('exits with 1 when the probe refuses a platform token', async () => {
    status.probes = { telegram: { ok: false, reason: 'HTTP 401' } };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await channelCommand().parseAsync(['status', '--probe', '--json'], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0][0])).platforms).toEqual({ telegram: { ok: false, reason: 'HTTP 401' } });
  });
});
