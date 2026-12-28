/**
 * Access boundaries of the connector routes and the gate that applies to them.
 *
 * Ported from loopx value-connectors (Apache-2.0), file
 * loopx/capabilities/value_connectors/docs/agent-reach-ops-source-map.md:
 * the route table (boundary per route), the rule that a route needing cookies,
 * platform login, private groups or DMs stops at metadata and opens a gate, and
 * the unknown-route default (review first).
 */
export declare const BOUNDARIES: readonly ["public_no_login", "logged_in_read", "private_needs_review", "forbidden"];
export type Boundary = (typeof BOUNDARIES)[number];
/** The routes of the boundary table, in table order. */
export declare const KNOWN_ROUTES: readonly string[];
/** The boundary of a channel reported by Agent-Reach. A channel outside the table needs review before any read. */
export declare function routeBoundary(channel: string): Boundary;
/**
 * Maturity 0-3 of a GitHub repository from its stars: 1000 or more is mature (3), 100 or more emerging (2),
 * 10 or more weak but visible (1), fewer is exploratory (0). Scale from the loopx source map.
 */
export declare function githubMaturityScore(stars: number): 0 | 1 | 2 | 3;
/** The owner-facing gate text for a route, or null when the route may be read as it is. */
export declare function routeGate(boundary: Boundary, status: string): string | null;
