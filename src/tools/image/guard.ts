/**
 * Limits and the handling of text that comes from an image provider: the size caps, the masking of keys, the cut to
 * 4096 characters and the untrusted frame. Ported from the limits and the prose handling of the source tool (gajae-code
 * packages/coding-agent/src/tools/image-gen.ts, MIT licence).
 */

import { redactTokens } from '../../notifications/redact.js';
import { frameUntrusted } from '../tool-output.js';

/** A provider reply larger than this is refused (64 MiB). */
export const PROVIDER_BODY_MAX_BYTES = 64 * 1024 * 1024;

/** An image downloaded from a URL, or read from a file, larger than this is refused (35 MiB). */
export const IMAGE_MAX_BYTES = 35 * 1024 * 1024;

/** The input images of one call, together by their bytes: at most this many (64 MiB). */
export const IMAGE_INPUTS_MAX_BYTES = 64 * 1024 * 1024;

export const IMAGE_TOTAL_TOO_LARGE_MESSAGE = 'The input images of one call exceed the total of 64 MiB.';

/** A download may follow this many redirects; the next one is an error. */
export const IMAGE_MAX_REDIRECTS = 5;

/** Provider prose is cut to this many characters before it is framed. */
export const PROVIDER_TEXT_MAX_CHARS = 4096;

export const PROVIDER_OVERSIZED_MESSAGE = 'Provider image response exceeded the supported size.';

/** An ANSI escape sequence: a CSI, an OSC (ended by BEL or ST), or a two-character escape. */
const ANSI_SEQUENCE_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** The C0 and C1 control characters, except the line feed and the tab. */
const CONTROL_CHARACTER_PATTERN = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Removes the ANSI sequences and the control characters from `text`, masks the literal key, then masks the key shapes.
 * Every text from a provider goes through this, so a key the provider echoes back does not reach the model, and a
 * control sequence does not reach the model or the terminal.
 */
export function redactProviderText(text: string, apiKey: string | undefined): string {
  const plain = text.replace(ANSI_SEQUENCE_PATTERN, '').replace(CONTROL_CHARACTER_PATTERN, '');
  // The literal key goes first: the shape masks stop at a dot, so they would leave the tail of a key that has one.
  const literal = apiKey ? plain.split(apiKey).join('[redacted]') : plain;
  return redactTokens(literal, { keyShapes: true });
}

/** The end of a head of at most `max` code units: one unit less when the cut would split a surrogate pair. */
function headEnd(text: string, max: number): number {
  const end = Math.min(max, text.length);
  const code = text.charCodeAt(end - 1);
  return end < text.length && code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/** The start of a tail of at most `max` code units: one unit later when the cut would split a surrogate pair. */
function tailStart(text: string, max: number): number {
  const start = Math.max(0, text.length - max);
  const code = text.charCodeAt(start);
  return start > 0 && code >= 0xdc00 && code <= 0xdfff ? start + 1 : start;
}

/** The head of `text`, at most `max` code units long, without a surrogate pair cut in two. */
export function cutHead(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, headEnd(text, max));
}

/**
 * Cuts provider prose to PROVIDER_TEXT_MAX_CHARS, keeping its head and its tail, with a marker in the middle. Neither
 * end of the cut splits a surrogate pair.
 */
export function cutProviderText(text: string): string {
  if (text.length <= PROVIDER_TEXT_MAX_CHARS) return text;
  const budget = PROVIDER_TEXT_MAX_CHARS - 1;
  const headLength = Math.floor(budget / 2);
  return `${text.slice(0, headEnd(text, headLength))}…${text.slice(tailStart(text, budget - headLength))}`;
}

/**
 * The provider's prose as text for the model: masked, cut, then framed as untrusted data. The frame is added last, so
 * the cut never removes it.
 */
export function frameProviderText(text: string, apiKey: string | undefined, source: string): string {
  return frameUntrusted(cutProviderText(redactProviderText(text, apiKey)), { tool: 'generate_image', source });
}
