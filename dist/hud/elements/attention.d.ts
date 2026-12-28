/**
 * OMC HUD - Attention Element
 *
 * Renders how many sessions and OMC items wait for you, with the first ones, and how many wishes are open.
 * Renders nothing when neither waits.
 */
import type { AttentionCache } from '../../features/attention/index.js';
/**
 * Format: ATTN 2: s1 permission, s2 blocked | WISHES 1
 */
export declare function renderAttention(cache: AttentionCache | null | undefined): string | null;
