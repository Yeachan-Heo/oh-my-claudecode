/**
 * `omc tracker dupcheck`: is a draft a duplicate of an issue, a related issue, or already being fixed?
 *
 * Without a calibration (`.omc/tracker/fit.json`) the verdict is `related` at most, except when the title overlaps at
 * least 0.8 and a frame or an error code is shared: then `duplicate_of`. With a calibration the logistic model gives
 * the probability for each issue. A failing gh never gives `none`: the result says `unknown` with the epistemic state
 * `degraded` (gh failed) or `unavailable` (gh is missing).
 */
import { type LogisticModel } from './calibrate.js';
import { type GhRunner } from './gh.js';
import { type Draft } from './score.js';
export type Verdict = 'duplicate_of' | 'fix_in_flight' | 'related' | 'none' | 'unknown';
export type Epistemic = 'uncalibrated' | 'calibrated' | 'degraded' | 'unavailable';
export interface TriageItem {
    kind: 'issue' | 'pr';
    number: number;
    title: string;
    url: string;
    confidence: number;
    reasons: string[];
}
export interface DupcheckResult {
    verdict: Verdict;
    epistemic: Epistemic;
    items: TriageItem[];
    warning?: string;
}
export interface DupcheckInput extends Draft {
    /** Path the fix would change: an open pull request that mentions it is listed with confidence 0.5. */
    path?: string;
}
export interface DupcheckOptions {
    run: GhRunner;
    model?: LogisticModel;
    /** Repository to search, as `owner/name` or `host/owner/name`; the repository of the working directory when absent. */
    repo?: string;
}
export declare function dupcheck(input: DupcheckInput, options: DupcheckOptions): Promise<DupcheckResult>;
