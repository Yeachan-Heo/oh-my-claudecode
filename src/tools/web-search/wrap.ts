/**
 * The reply of web_search: a meta line, then the rows inside one untrusted-data envelope. The envelope is the frame the
 * hooks use (untrustedEnvelopeAround in scripts/lib/context-text-sanitize.mjs). The whole reply stays within
 * WEB_SEARCH_BUDGET_BYTES: the longest texts are cut first, so the shorter texts stay whole. The last rows go only when
 * the URLs alone do not fit.
 */

import { untrustedEnvelopeAround } from '../../../scripts/lib/context-text-sanitize.mjs';
import type { WebRow } from './types.js';

export const WEB_SEARCH_BUDGET_BYTES = 12_000;

export interface WebSearchMeta {
  provider?: string;
  cached: boolean;
}

// The fields a budget can cut. The kind, the URL, the date and the status are never cut.
const TEXT_FIELDS: readonly string[] = ['title', 'snippet', 'message'];

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

/** The bytes a text takes inside a JSON string, without its quotes. */
const jsonBytes = (text: string): number => byteLength(JSON.stringify(text)) - 2;

/** The longest prefix of whole characters whose JSON form fits in `cap` bytes. */
function cutText(text: string, cap: number): string {
  let used = 0;
  let end = 0;
  for (const character of text) {
    used += jsonBytes(character);
    if (used > cap) break;
    end += character.length;
  }
  return text.slice(0, end);
}

/** One row as a JSON line whose text fields are cut to `cap` bytes. A field cut to nothing is left out. */
function rowLine(row: WebRow, cap: number): string {
  const fields = Object.entries(row)
    .map(([key, value]): [string, unknown] => [
      key,
      TEXT_FIELDS.includes(key) && typeof value === 'string' ? cutText(value, cap) : value,
    ])
    .filter(([, value]) => value !== '');
  return JSON.stringify(Object.fromEntries(fields));
}

function bodyAt(rows: WebRow[], cap: number): string {
  return rows.map((row) => rowLine(row, cap)).join('\n');
}

/** The largest text of any row, in JSON bytes: a cap at this size cuts nothing. */
function longestText(rows: WebRow[]): number {
  let longest = 0;
  for (const row of rows) {
    for (const field of TEXT_FIELDS) {
      const value = row[field as keyof WebRow];
      if (typeof value === 'string') longest = Math.max(longest, jsonBytes(value));
    }
  }
  return longest;
}

/** The reply for a list of rows. A row past the room is dropped, and the flag `truncated` says so. */
export function frameWebSearch(rows: WebRow[], meta: WebSearchMeta, budget: number = WEB_SEARCH_BUDGET_BYTES): string {
  const metaLine = (truncated: boolean): string => JSON.stringify({ ...meta, truncated });
  // The flag is written as true or false, so the room is reserved for the longer of the two meta lines.
  const reserved = Math.max(byteLength(metaLine(false)), byteLength(metaLine(true)));
  const room = budget - reserved - 1; // 1: the line break after the meta line
  // The size is measured on the framed body: the envelope escapes every closing marker in the body, which grows it.
  const fits = (body: string): boolean => byteLength(untrustedEnvelopeAround(body, 'unknown')) <= room;

  // Whole rows first: the URLs of the longest prefix that fits without any text are kept.
  let kept = rows.length;
  while (kept > 0 && !fits(bodyAt(rows.slice(0, kept), 0))) kept -= 1;
  const shown = rows.slice(0, kept);
  let truncated = kept < rows.length;

  let body = bodyAt(shown, Infinity);
  if (!fits(body)) {
    // The texts then share one cap: a text shorter than the cap stays whole, a longer one is cut to the cap.
    truncated = true;
    let low = 0;
    let high = longestText(shown);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(bodyAt(shown, mid))) low = mid;
      else high = mid - 1;
    }
    body = bodyAt(shown, low);
  }
  return `${metaLine(truncated)}\n${untrustedEnvelopeAround(body, 'unknown')}`;
}
