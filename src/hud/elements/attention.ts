/**
 * OMC HUD - Attention Element
 *
 * Renders how many sessions and OMC items wait for you, with the first ones, and how many wishes are open.
 * Renders nothing when neither waits.
 */

import type { AttentionCache } from '../../features/attention/index.js';
import { yellow } from '../colors.js';

const SHOWN_ITEMS = 3;

/**
 * Format: ATTN 2: s1 permission, s2 blocked | WISHES 1
 */
export function renderAttention(cache: AttentionCache | null | undefined): string | null {
  if (!cache) return null;
  const parts: string[] = [];
  if (cache.items.length > 0) {
    const shown = cache.items
      .slice(0, SHOWN_ITEMS)
      .map((item) => `${(item.session_id ?? '-').slice(0, 8)} ${item.kind}`);
    const more = cache.items.length > SHOWN_ITEMS ? ` +${cache.items.length - SHOWN_ITEMS}` : '';
    parts.push(`${yellow(`ATTN ${cache.items.length}:`)} ${shown.join(', ')}${more}`);
  }
  if (cache.wishes.length > 0) parts.push(`WISHES ${cache.wishes.length}`);
  return parts.length > 0 ? parts.join(' | ') : null;
}
