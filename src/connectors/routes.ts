/**
 * Access boundaries of the connector routes and the gate that applies to them.
 *
 * Ported from loopx value-connectors (Apache-2.0), file
 * loopx/capabilities/value_connectors/docs/agent-reach-ops-source-map.md:
 * the route table (boundary per route), the rule that a route needing cookies,
 * platform login, private groups or DMs stops at metadata and opens a gate, and
 * the unknown-route default (review first).
 */

export const BOUNDARIES = ['public_no_login', 'logged_in_read', 'private_needs_review', 'forbidden'] as const;
export type Boundary = (typeof BOUNDARIES)[number];

const ROUTE_BOUNDARIES: Readonly<Record<string, Boundary>> = {
  github: 'logged_in_read',
  web: 'public_no_login',
  rss: 'public_no_login',
  v2ex: 'public_no_login',
  bilibili: 'public_no_login',
};

/** The boundary of a channel reported by Agent-Reach. A channel outside the table needs review before any read. */
export function routeBoundary(channel: string): Boundary {
  return ROUTE_BOUNDARIES[channel] ?? 'private_needs_review';
}

/** The owner-facing gate text for a route, or null when the route may be read as it is. */
export function routeGate(boundary: Boundary, status: string): string | null {
  if (boundary === 'forbidden') return 'forbidden route: no read is allowed';
  if (boundary === 'private_needs_review') {
    return 'private or login-gated route: metadata only; owner review before any body read';
  }
  if (status === 'needs_login') return 'login required: metadata only until the owner logs in';
  return null;
}
