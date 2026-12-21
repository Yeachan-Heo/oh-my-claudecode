/**
 * Home Assistant REST client shared by the ha_* tools, the message_channel reply and the state_changed source.
 * The connection comes from HASS_URL and HASS_TOKEN. Errors never carry the token.
 */

import type { HttpClient, HttpRequest } from '../notifications/channel-transports.js';

const DEFAULT_URL = 'http://homeassistant.local:8123';

export interface HaConnection {
  url: string;
  token: string;
}

/** The connection from the environment, or null when HASS_TOKEN is not set. */
export function haConnection(env: NodeJS.ProcessEnv): HaConnection | null {
  const token = env.HASS_TOKEN?.trim();
  if (!token) return null;
  return { url: env.HASS_URL?.trim() || DEFAULT_URL, token };
}

/** One REST call. Returns the parsed JSON body, or null for an empty body. */
export async function haRest(
  http: HttpClient,
  conn: HaConnection,
  method: HttpRequest['method'],
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await http({
    method,
    url: new URL(path, conn.url).toString(),
    headers: { Authorization: `Bearer ${conn.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`home assistant ${method} ${path}: HTTP ${response.status}`);
  }
  return response.body === '' ? null : (JSON.parse(response.body) as unknown);
}
