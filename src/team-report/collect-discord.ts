/**
 * Discord channel counts for a team report. Reads
 * `GET /channels/<id>/messages?limit=100&after=<snowflake>` with the bot token
 * from the `discord-bot` notification profile. The cursor starts at the
 * window start (a snowflake built from its time) and moves to the highest id
 * seen on each page; a page shorter than the limit ends the read.
 */

import { redactConversationText } from '../notifications/redact.js';
import { inWindow, type ReportWindow } from './collect-github.js';

export const DISCORD_API = 'https://discord.com/api/v10';
const PAGE_SIZE = 100;
const DISCORD_EPOCH_MS = BigInt(1420070400000);
/** Discord asks bots to name themselves in the User-Agent: DiscordBot (url or name, version). */
const USER_AGENT = 'DiscordBot (omc, team-report)';
const REQUEST_TIMEOUT_MS = 30_000;
/** A rate limit is retried once, after the server's retry_after, but never for longer than this. */
const MAX_RETRY_WAIT_MS = 10_000;

export interface DiscordMessage {
  /** Discord username of the author */
  person: string;
  /** ISO 8601 */
  at: string;
  /** Present only when the report asked for message text */
  content?: string;
}

interface DiscordApiMessage {
  id: string;
  timestamp: string;
  content?: string;
  author?: { username?: string; bot?: boolean };
}

/** The smallest snowflake created at or after `ms`: the first id a read after that time must use. */
export function snowflakeAt(ms: number): bigint {
  return (BigInt(ms) - DISCORD_EPOCH_MS) << BigInt(22);
}

export interface DiscordReadOptions {
  channelId: string;
  token: string;
  window: ReportWindow;
  includeText: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * One GET with a timeout. A 429 is retried once after its retry_after; a second failure or any other non-OK status throws.
 * The token only goes into the Authorization header.
 */
async function getPage(fetchImpl: typeof fetch, url: string, token: string, channelId: string): Promise<unknown> {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bot ${token}`, 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 429 && attempt === 1) {
      const body = (await response.json().catch(() => ({}))) as { retry_after?: unknown };
      const seconds = typeof body.retry_after === 'number' && body.retry_after >= 0 ? body.retry_after : 1;
      await new Promise((resolve) => setTimeout(resolve, Math.min(seconds * 1000, MAX_RETRY_WAIT_MS)));
      continue;
    }
    if (!response.ok) throw new Error(`Discord returned HTTP ${response.status} for channel ${channelId}`);
    return response.json();
  }
}

/** Bot-authored messages are not team activity and are skipped. */
export async function collectDiscord(options: DiscordReadOptions): Promise<DiscordMessage[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const endMs = Date.parse(options.window.end);
  let cursor = snowflakeAt(Date.parse(options.window.start));
  const messages: DiscordMessage[] = [];

  for (;;) {
    const url = `${DISCORD_API}/channels/${options.channelId}/messages?limit=${PAGE_SIZE}&after=${cursor}`;
    const page = (await getPage(fetchImpl, url, options.token, options.channelId)) as DiscordApiMessage[];
    if (!Array.isArray(page) || page.length === 0) break;

    let highest = cursor;
    let pastEnd = false;
    for (const message of page) {
      const id = BigInt(message.id);
      if (id > highest) highest = id;
      const time = Date.parse(message.timestamp);
      if (time > endMs) pastEnd = true;
      if (!inWindow(message.timestamp, options.window) || message.author?.bot) continue;
      messages.push({
        person: message.author?.username ?? 'unknown',
        at: new Date(time).toISOString(),
        ...(options.includeText ? { content: redactConversationText(message.content ?? '') } : {}),
      });
    }

    // Ids grow with time, so a page that reaches past the window end means the rest is out of range.
    if (pastEnd || page.length < PAGE_SIZE || highest === cursor) break;
    cursor = highest;
  }
  return messages;
}
