import { describe, expect, it, vi } from 'vitest';
import { collectDiscord, DISCORD_API, snowflakeAt } from '../collect-discord.js';
import {
  DISCORD_CHANNEL,
  DISCORD_START_MS,
  DISCORD_TOKEN,
  DISCORD_WINDOW,
  discordMessage,
  jsonResponse,
  twoPageChannel,
} from './discord-fixture.js';

describe('collectDiscord', () => {
  it('reads two pages, moves the after cursor to the last id of page one, and counts 150 messages', async () => {
    const fetchImpl = twoPageChannel();
    const messages = await collectDiscord({
      channelId: DISCORD_CHANNEL,
      token: DISCORD_TOKEN,
      window: DISCORD_WINDOW,
      includeText: false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(messages).toHaveLength(150);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [firstUrl, firstInit] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(firstUrl).toBe(`${DISCORD_API}/channels/${DISCORD_CHANNEL}/messages?limit=100&after=${snowflakeAt(DISCORD_START_MS)}`);
    const secondUrl = (fetchImpl.mock.calls[1] as unknown as [string])[0];
    expect(secondUrl).toContain(`/channels/${DISCORD_CHANNEL}/messages?limit=100&after=`);
    expect(secondUrl).not.toBe(firstUrl);
    expect((firstInit.headers as Record<string, string>).Authorization).toBe(`Bot ${DISCORD_TOKEN}`);
    expect(firstUrl).not.toContain(DISCORD_TOKEN);
  });

  it('keeps no message text unless asked, and keeps it when includeText is set', async () => {
    const base = { channelId: DISCORD_CHANNEL, token: DISCORD_TOKEN, window: DISCORD_WINDOW };
    const quiet = await collectDiscord({ ...base, includeText: false, fetchImpl: twoPageChannel() as unknown as typeof fetch });
    expect(quiet[0]).not.toHaveProperty('content');

    const verbose = await collectDiscord({ ...base, includeText: true, fetchImpl: twoPageChannel() as unknown as typeof fetch });
    expect(verbose[0].content).toBe('message 1');
  });

  it('masks an Authorization value and a bare token-shaped value in message text, and keeps prose that names a bot or a bearer', async () => {
    const page = ['the bot handled it', 'Bearer of bad news', 'Authorization: Bearer shortcred1', 'Bot abcdefghijklmnopqrstuvwxyz0123'].map(
      (content, i) => discordMessage(i + 1, { content }),
    );
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes(`after=${snowflakeAt(DISCORD_START_MS)}`) ? jsonResponse(page) : jsonResponse([]),
    );
    const messages = await collectDiscord({
      channelId: DISCORD_CHANNEL,
      token: DISCORD_TOKEN,
      window: DISCORD_WINDOW,
      includeText: true,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(messages.map((m) => m.content)).toEqual(['the bot handled it', 'Bearer of bad news', 'Authorization: Bearer ****', 'Bot ****']);
  });

  it('skips bot authors and messages outside the window', async () => {
    const bot = discordMessage(1, { author: { username: 'deploy-bot', bot: true } });
    const late = discordMessage(2, { timestamp: new Date(Date.parse(DISCORD_WINDOW.end) + 60_000).toISOString() });
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes(`after=${snowflakeAt(DISCORD_START_MS)}`) ? jsonResponse([bot, discordMessage(3), late]) : jsonResponse([]),
    );
    const messages = await collectDiscord({
      channelId: DISCORD_CHANNEL,
      token: DISCORD_TOKEN,
      window: DISCORD_WINDOW,
      includeText: false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(messages.map((m) => m.person)).toEqual(['bob']);
  });

  it('fails with the HTTP status and never with the token', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ message: 'Missing Access' }, 403));
    const read = collectDiscord({
      channelId: DISCORD_CHANNEL,
      token: DISCORD_TOKEN,
      window: DISCORD_WINDOW,
      includeText: false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(read).rejects.toThrow(`Discord returned HTTP 403 for channel ${DISCORD_CHANNEL}`);
    await read.catch((error: Error) => expect(error.message).not.toContain(DISCORD_TOKEN));
  });

  it('sends a descriptive User-Agent and a timeout signal with every read', async () => {
    const fetchImpl = twoPageChannel();
    await collectDiscord({
      channelId: DISCORD_CHANNEL,
      token: DISCORD_TOKEN,
      window: DISCORD_WINDOW,
      includeText: false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['User-Agent']).toMatch(/^DiscordBot \(omc, /);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('retries one 429 after retry_after and reads the channel', async () => {
    const inner = twoPageChannel();
    let limited = false;
    const fetchImpl = vi.fn(async (url: string) => {
      if (!limited) {
        limited = true;
        return jsonResponse({ message: 'You are being rate limited.', retry_after: 0 }, 429);
      }
      return inner(url);
    });
    const messages = await collectDiscord({
      channelId: DISCORD_CHANNEL,
      token: DISCORD_TOKEN,
      window: DISCORD_WINDOW,
      includeText: false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(messages).toHaveLength(150);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('gives up after one retry when the limit persists', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ message: 'You are being rate limited.', retry_after: 0 }, 429));
    const read = collectDiscord({
      channelId: DISCORD_CHANNEL,
      token: DISCORD_TOKEN,
      window: DISCORD_WINDOW,
      includeText: false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(read).rejects.toThrow('HTTP 429');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('builds snowflakes that grow with time, and the epoch maps to zero', () => {
    expect(snowflakeAt(DISCORD_START_MS + 1000) > snowflakeAt(DISCORD_START_MS)).toBe(true);
    expect(snowflakeAt(Date.parse('2015-01-01T00:00:00Z'))).toBe(BigInt(0));
  });
});
