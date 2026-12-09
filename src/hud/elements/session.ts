/**
 * OMC HUD - Session Health Element
 *
 * Renders session duration or session ID with health indicator coloring.
 */

import type { SessionHealth } from '../types.js';
import { green, red, yellow } from '../colors.js';

/**
 * Extract and sanitize the first 8 characters of a session ID.
 * Strips anything that is not [A-Za-z0-9-].
 * Returns null if the sanitized ID is empty.
 */
function sanitizeSessionId(sessionId: string | null | undefined): string | null {
  if (!sessionId || typeof sessionId !== 'string') return null;

  // Keep only alphanumeric and dashes
  const sanitized = sessionId.replace(/[^A-Za-z0-9-]/g, '');

  // Take first 8 characters
  const truncated = sanitized.substring(0, 8);

  // Return null if nothing left after sanitization
  return truncated.length > 0 ? truncated : null;
}

/**
 * Render session health indicator.
 *
 * Format (duration mode): session:45m
 * Format (id mode): session:abcd1234
 *
 * Both modes use the health colour (green/yellow/red).
 */
export function renderSession(
  session: SessionHealth | null,
  displayMode?: 'duration' | 'id',
  sessionId?: string | null,
): string | null {
  if (!session) return null;

  const colorize = session.health === 'critical' ? red
    : session.health === 'warning' ? yellow
    : green;

  if (displayMode === 'id') {
    const cleanId = sanitizeSessionId(sessionId);
    if (!cleanId) return null;
    return `session:${colorize(cleanId)}`;
  }

  // Default to duration mode
  return `session:${colorize(`${session.durationMinutes}m`)}`;
}
