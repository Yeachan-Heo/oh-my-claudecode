/**
 * Reads one push run from GitHub with `gh api` and checks it against the policy. `gh` holds the credentials; OMC
 * never reads or passes a token. Any check that does not hold refuses the whole collection.
 */
import type { CiBundleBody } from './bundle.js';
import { type CiPolicy } from './policy.js';
/** One GET through `gh api`. A failure reports the error code or exit status and gh's stderr, capped. */
export type GhGet = (endpoint: string) => unknown;
/**
 * Collects the evidence body for one attempt of one run. `now` is the time the age limit is measured from.
 * `ghBinary` is the gh executable; the default looks it up on PATH.
 */
export declare function collectCiBundle(policy: CiPolicy, run: number, attempt: number, now: number, ghBinary?: string): CiBundleBody;
