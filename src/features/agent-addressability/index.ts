/**
 * Agent short ids for display.
 *
 * Listings show an unnamed agent's short id after its description, so a
 * listing line can be matched to an agent id. A short id is display text
 * only and is never an address.
 */

/** Length of the short id shown in listings. */
const SHORT_ID_LENGTH = 7;

/** First `length` characters of an agent id, for display only. */
export function shortId(id: string, length: number = SHORT_ID_LENGTH): string {
  if (!id) return '';
  return id.length <= length ? id : id.slice(0, length);
}
