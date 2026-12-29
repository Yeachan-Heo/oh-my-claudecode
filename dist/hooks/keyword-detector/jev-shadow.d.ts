/**
 * Shadow judgment point wired to the keyword detector (issue #3669,
 * ticket 02).
 *
 * The point declaration (questions, blocking flag) lives in the jev registry
 * (hooks/jev/points.ts); this module keeps only the twin heuristic and the
 * call-specific state construction. The point is detector-type
 * (blocking:false): the detector's existing computation is the heuristic twin
 * and always decides; Jev's answer is only recorded for later comparison.
 * resolveJudgment never rejects on the Jev path, so callers fire it
 * without awaiting it — prompt submission latency is unchanged. With
 * TYPESAFE_API_KEY unset (and no literal loopback endpoint) the resolver
 * short-circuits to the twin with zero HTTP calls.
 */
import type { ResolveResult } from '../jev/index.js';
/**
 * Point "intent" (ticket 02): the detector's existing trigger answer decides
 * in shadow/off mode; Jev's Noul judgment is recorded per prompt. In active
 * mode, Jev's answer is used to decide whether this is an intent request.
 */
export declare function recordIntentShadow(prompt: string, fetchFn?: typeof fetch): Promise<ResolveResult<boolean>>;
