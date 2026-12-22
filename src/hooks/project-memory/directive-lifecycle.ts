/**
 * Directive lifecycle: stable ids, optional expiry and the active filter.
 */

import { createHash } from 'node:crypto';
import type { UserDirective } from './types.js';

const TTL_PATTERN = /^(\d+)([smhd])$/;
const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

// A Date holds only the epoch milliseconds within 8.64e15 of zero, so a larger value has no ISO text.
function isInDateRange(epochMs: number): boolean {
  return Number.isSafeInteger(epochMs) && !Number.isNaN(new Date(epochMs).getTime());
}

/**
 * Return the id of a directive. Entries written before ids existed get a
 * derived id from their timestamp and text, so the same entry keeps the same id.
 */
export function directiveId(directive: UserDirective): string {
  if (directive.id) return directive.id;
  const hash = createHash('sha1')
    .update(`${directive.timestamp}\n${directive.directive}`)
    .digest('hex');
  return `dir-${hash.slice(0, 8)}`;
}

/**
 * Resolve the expiry of a new directive. `ttl` is a positive integer followed
 * by `s`, `m`, `h` or `d` and is counted from `now`. `expiresAt` is an absolute
 * epoch millisecond value that must be later than `now`. Giving both is an error.
 */
export function resolveExpiry(
  expiresAt: number | undefined,
  ttl: string | undefined,
  now: number = Date.now(),
): number | undefined {
  if (expiresAt !== undefined && ttl !== undefined) {
    throw new Error('ttl and expiresAt cannot be used together');
  }
  if (ttl === undefined) {
    if (expiresAt === undefined) return undefined;
    if (!isInDateRange(expiresAt)) throw new Error('invalid expiresAt');
    if (expiresAt <= now) throw new Error('expiresAt is in the past');
    return expiresAt;
  }

  const match = TTL_PATTERN.exec(ttl);
  if (!match) throw new Error('invalid ttl');
  const amount = Number(match[1]);
  const expiry = now + amount * UNIT_MS[match[2]];
  if (amount === 0 || !isInDateRange(expiry)) throw new Error('invalid ttl');
  return expiry;
}

/**
 * A directive is active until its expiry. Only a finite numeric expiresAt can lapse: an entry without one, or with
 * null or text there (a hand-edited file), never expires.
 */
export function isDirectiveActive(directive: UserDirective, now: number): boolean {
  const { expiresAt } = directive;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return true;
  return now < expiresAt;
}

/**
 * Keep the directives that are still active at `now`, in their original order.
 */
export function activeDirectives(directives: UserDirective[], now: number): UserDirective[] {
  return directives.filter((directive) => isDirectiveActive(directive, now));
}

/**
 * Return the directives without the one with `id`. Throws when no directive has that id.
 */
export function removeDirectiveById(directives: UserDirective[], id: string): UserDirective[] {
  const index = directives.findIndex((directive) => directiveId(directive) === id);
  if (index === -1) throw new Error('directive not found');
  return [...directives.slice(0, index), ...directives.slice(index + 1)];
}

export interface DirectiveEntry extends UserDirective {
  id: string;
  active: boolean;
}

/**
 * Every directive with its id and whether it is active at `now`, including expired ones.
 */
export function listDirectives(directives: UserDirective[], now: number): DirectiveEntry[] {
  return directives.map((directive) => ({
    ...directive,
    id: directiveId(directive),
    active: isDirectiveActive(directive, now),
  }));
}
