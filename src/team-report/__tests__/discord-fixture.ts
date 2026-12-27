/**
 * Fake Discord REST channel for team-report tests. Not a test file: it is
 * imported by the collector and CLI tests. No request leaves the process.
 */

import { vi } from 'vitest';
import { snowflakeAt } from '../collect-discord.js';
import { reportWindow } from '../collect-github.js';

export const DISCORD_CHANNEL = '123456789012345678';
export const DISCORD_TOKEN = 'test-bot-token-not-real';
export const DISCORD_WINDOW = reportWindow('day', new Date('2026-12-19T00:00:00.000Z'));
export const DISCORD_START_MS = Date.parse(DISCORD_WINDOW.start);

/** Message i (1-based) is one second after the window start; its id is the snowflake of that time. */
export function discordMessage(i: number, extra: Record<string, unknown> = {}) {
  const at = DISCORD_START_MS + i * 1000;
  return {
    id: snowflakeAt(at).toString(),
    timestamp: new Date(at).toISOString(),
    content: `message ${i}`,
    author: { username: i % 2 === 0 ? 'alice' : 'bob' },
    ...extra,
  };
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Two pages: 100 messages, then 50 after the last id of the first page. The shorter second page ends the read. */
export function twoPageChannel() {
  const first = Array.from({ length: 100 }, (_, i) => discordMessage(i + 1));
  const second = Array.from({ length: 50 }, (_, i) => discordMessage(101 + i));
  const lastIdOfFirst = first[first.length - 1].id;
  const startCursor = snowflakeAt(DISCORD_START_MS).toString();
  return vi.fn(async (url: string) => {
    if (url.includes(`after=${startCursor}`)) return jsonResponse(first);
    if (url.includes(`after=${lastIdOfFirst}`)) return jsonResponse(second);
    return jsonResponse([]);
  });
}
