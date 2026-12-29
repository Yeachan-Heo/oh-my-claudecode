/**
 * Directive lifecycle: stable ids, optional expiry and the active filter.
 */
import type { UserDirective } from './types.js';
/**
 * Return the id of a directive. Entries written before ids existed get a
 * derived id from their timestamp and text, so the same entry keeps the same id.
 */
export declare function directiveId(directive: UserDirective): string;
/**
 * Resolve the expiry of a new directive. `ttl` is a positive integer followed
 * by `s`, `m`, `h` or `d` and is counted from `now`. `expiresAt` is an absolute
 * epoch millisecond value that must be later than `now`. Giving both is an error.
 */
export declare function resolveExpiry(expiresAt: number | undefined, ttl: string | undefined, now?: number): number | undefined;
/**
 * A directive is active until its expiry. Only a finite numeric expiresAt can lapse: an entry without one, or with
 * null or text there (a hand-edited file), never expires.
 */
export declare function isDirectiveActive(directive: UserDirective, now: number): boolean;
/**
 * Keep the directives that are still active at `now`, in their original order.
 */
export declare function activeDirectives(directives: UserDirective[], now: number): UserDirective[];
/**
 * Return the directives without the one with `id`. Throws when no directive has that id.
 */
export declare function removeDirectiveById(directives: UserDirective[], id: string): UserDirective[];
export interface DirectiveEntry extends UserDirective {
    id: string;
    active: boolean;
}
/**
 * Every directive with its id and whether it is active at `now`, including expired ones.
 */
export declare function listDirectives(directives: UserDirective[], now: number): DirectiveEntry[];
