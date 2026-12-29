/**
 * One POST to a Letta Cloud route that returns audio (speech, music). Letta forwards the request with its own key and charges
 * the organization's credits. A 500 reply is retried once; a 402 reply names the credits and is not retried; any other
 * non-2xx reply is reported with its status and a masked excerpt framed as an untrusted reply. The excerpt is cut, except a
 * 400 that names bad_prompt or bad_composition_plan: its suggestion is kept whole up to 32 000 characters. The error text never
 * holds the key.
 */
import { type LettaSettings } from '../../scripts/lib/letta-client.mjs';
/** The audio bytes of a Letta route. `path` starts with a slash and may carry a query string. */
export declare function lettaPost(settings: LettaSettings, path: string, body: unknown, timeoutMs: number, label: string): Promise<Buffer>;
