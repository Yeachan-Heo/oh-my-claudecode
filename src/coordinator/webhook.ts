import { CoordinatorError } from './envelope.js';
import { lastSeq, readEvents, type CoordinatorEvent } from './events.js';

/**
 * Optional webhook of new events: OMC_COORDINATOR_MCP_WEBHOOK_URL. Each new event row is POSTed as JSON, once, with a
 * 3 s limit and no retries. An address is accepted only over https, or over http to the loopback address.
 */

const POST_TIMEOUT_MS = 3_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const delivered = new Map<string, number>();
// The urls with a delivery run in progress: a run that starts while one is still posting returns at once.
const running = new Set<string>();

/** The webhook address from the environment, or undefined when none is set. Throws webhook_url_refused for an unsafe one. */
export function webhookTargetOf(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.OMC_COORDINATOR_MCP_WEBHOOK_URL?.trim();
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CoordinatorError('webhook_url_refused', 'OMC_COORDINATOR_MCP_WEBHOOK_URL is not a URL');
  }
  if (parsed.protocol === 'https:') return raw;
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) return raw;
  throw new CoordinatorError('webhook_url_refused', 'the webhook needs https, or http to the loopback address');
}

async function post(url: string, body: CoordinatorEvent): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      // A redirect would send the event body to another address, which the https or loopback check never saw.
      redirect: 'error',
    });
  } catch {
    // no retries: a failed post is not delivered again, and never stops the coordinator
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts the position of each key at its current end, so a server start does not post the rows already in the logs. A key
 * that is first seen later starts at 0: all of its rows are new.
 */
export function seedWebhookCursors(url: string, keys: string[]): void {
  for (const key of keys) {
    delivered.set(`${url}\n${key}`, lastSeq(key));
  }
}

/**
 * Posts the rows of each key that are newer than the last row delivered to this url. Returns the number of rows posted.
 * The position is kept in memory per key and url, so a row is posted once per server process. A run that overlaps a
 * run still posting for the same url returns 0 at once, so no row is posted twice.
 */
export async function deliverWebhookEvents(url: string, keys: string[]): Promise<number> {
  if (running.has(url)) return 0;
  running.add(url);
  let posted = 0;
  try {
    for (const key of keys) {
      const cursorKey = `${url}\n${key}`;
      const from = delivered.get(cursorKey) ?? 0;
      const rows = readEvents(key, from, 500);
      for (const row of rows) {
        await post(url, row);
        posted += 1;
        delivered.set(cursorKey, row.seq);
      }
    }
  } finally {
    running.delete(url);
  }
  return posted;
}
