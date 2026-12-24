/**
 * OMC HUD - Session Health Element
 *
 * Renders session duration or session ID with health indicator coloring.
 */
import type { SessionHealth } from '../types.js';
/**
 * Render session health indicator.
 *
 * Format (duration mode): session:45m
 * Format (id mode): session:abcd1234
 *
 * Both modes use the health colour (green/yellow/red).
 */
export declare function renderSession(session: SessionHealth | null, displayMode?: 'duration' | 'id', sessionId?: string | null): string | null;
