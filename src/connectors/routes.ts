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

/** The routes of the boundary table, in table order. */
export const KNOWN_ROUTES: readonly string[] = Object.keys(ROUTE_BOUNDARIES);

/** The boundary of a channel reported by Agent-Reach. A channel outside the table needs review before any read. */
export function routeBoundary(channel: string): Boundary {
  // An own-property check: a channel named like an Object.prototype member (constructor, toString, ...) is not a route.
  return Object.hasOwn(ROUTE_BOUNDARIES, channel) ? ROUTE_BOUNDARIES[channel] : 'private_needs_review';
}

/**
 * Maturity 0-3 of a GitHub repository from its stars: 1000 or more is mature (3), 100 or more emerging (2),
 * 10 or more weak but visible (1), fewer is exploratory (0). Scale from the loopx source map.
 */
export function githubMaturityScore(stars: number): 0 | 1 | 2 | 3 {
  if (stars >= 1000) return 3;
  if (stars >= 100) return 2;
  if (stars >= 10) return 1;
  return 0;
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
