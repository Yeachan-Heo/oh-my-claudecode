/**
 * OMC HUD - Attention Element
 *
 * Renders how many sessions and OMC items wait for you, with the first ones. Renders nothing when none wait.
 */

import type { AttentionCache } from '../../features/attention/index.js';
import { yellow } from '../colors.js';

const SHOWN_ITEMS = 3;

/**
 * Format: ATTN 2: s1 permission, s2 blocked
 */
export function renderAttention(cache: AttentionCache | null | undefined): string | null {
  if (!cache || cache.items.length === 0) return null;
  const shown = cache.items
    .slice(0, SHOWN_ITEMS)
    .map((item) => `${(item.session_id ?? '-').slice(0, 8)} ${item.kind}`);
  const more = cache.items.length > SHOWN_ITEMS ? ` +${cache.items.length - SHOWN_ITEMS}` : '';
  return `${yellow(`ATTN ${cache.items.length}:`)} ${shown.join(', ')}${more}`;
}
