/**
 * One POST to a Letta Cloud route that returns audio (speech, music). Letta forwards the request with its own key and charges
 * the organization's credits. A 500 reply is retried once; a 402 reply names the credits and is not retried; any other
 * non-2xx reply is reported with its status and a masked, cut excerpt framed as an
 * untrusted reply. The error text never holds the key.
 */

import { type LettaSettings, lettaUrl } from '../../scripts/lib/letta-client.mjs';
import { frameUntrusted } from './tool-output.js';
import { maskSecrets, readReplyBytes } from './tts/http.js';

const ERROR_EXCERPT_CHARS = 300;

/** The audio bytes of a Letta route. `path` starts with a slash and may carry a query string. */
export async function lettaPost(
  settings: LettaSettings,
  path: string,
  body: unknown,
  timeoutMs: number,
  label: string,
): Promise<Buffer> {
  for (let attempt = 1; ; attempt += 1) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetch(lettaUrl(settings, path), {
        method: 'POST',
        headers: {
          accept: 'application/json, audio/*',
          authorization: `Bearer ${settings.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
      const bytes = await readReplyBytes(response);
      if (response.ok) {
        if (bytes.length === 0) throw new Error(`${label} returned no audio.`);
        return bytes;
      }
      if (response.status === 500 && attempt === 1) continue;
      if (response.status === 402) {
        throw new Error(`${label}: the Letta credits are not enough (402): top up the organization credits.`);
      }
      const excerpt = maskSecrets(bytes.toString('utf8'), settings.apiKey).slice(0, ERROR_EXCERPT_CHARS);
      throw new Error(`${label} failed (${response.status}): ${frameUntrusted(excerpt, { tool: label, source: 'reply' })}`);
    } catch (error) {
      if (signal.aborted) throw new Error(`${label} did not finish within ${Math.round(timeoutMs / 1000)} seconds.`);
      throw error;
    }
  }
}
