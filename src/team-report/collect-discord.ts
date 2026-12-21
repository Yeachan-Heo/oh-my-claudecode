/**
 * Discord channel counts for a team report. Reads
 * `GET /channels/<id>/messages?limit=100&after=<snowflake>` with the bot token
 * from the `discord-bot` notification profile. The cursor starts at the
 * window start (a snowflake built from its time) and moves to the highest id
 * seen on each page; a page shorter than the limit ends the read.
 */

import { redactTokens } from '../notifications/redact.js';
import { inWindow, type ReportWindow } from './collect-github.js';

export const DISCORD_API = 'https://discord.com/api/v10';
const PAGE_SIZE = 100;
const DISCORD_EPOCH_MS = BigInt(1420070400000);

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

/** Bot-authored messages are not team activity and are skipped. The token only goes into the Authorization header. */
export async function collectDiscord(options: DiscordReadOptions): Promise<DiscordMessage[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const endMs = Date.parse(options.window.end);
  let cursor = snowflakeAt(Date.parse(options.window.start));
  const messages: DiscordMessage[] = [];

  for (;;) {
    const url = `${DISCORD_API}/channels/${options.channelId}/messages?limit=${PAGE_SIZE}&after=${cursor}`;
    const response = await fetchImpl(url, { headers: { Authorization: `Bot ${options.token}` } });
    if (!response.ok) throw new Error(`Discord returned HTTP ${response.status} for channel ${options.channelId}`);
    const page = (await response.json()) as DiscordApiMessage[];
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
        ...(options.includeText ? { content: redactTokens(message.content ?? '') } : {}),
      });
    }

    // Ids grow with time, so a page that reaches past the window end means the rest is out of range.
    if (pastEnd || page.length < PAGE_SIZE || highest === cursor) break;
    cursor = highest;
  }
  return messages;
}
