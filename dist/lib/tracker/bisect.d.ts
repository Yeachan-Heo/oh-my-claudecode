/**
 * `omc tracker bisect`: ranks the first-parent commits between a good and a bad ref by the files they change, against
 * the frames of a report and the component directory. The ranking is a list of candidates, not a reproduction:
 * nothing is built or run here.
 */
export declare const BISECT_LABEL = "ranking of candidates, not a reproduction";
export interface BisectCandidate {
    sha: string;
    subject: string;
    files: string[];
    score: number;
}
export interface BisectInput {
    cwd: string;
    good: string;
    bad: string;
    frames: string[];
    component?: string;
}
export interface BisectResult {
    candidates: BisectCandidate[];
    /** Set when frames were given but none names a file changed between good and bad: the ranking then ignores them. */
    warning?: string;
}
export declare function rankCandidates(input: BisectInput): Promise<BisectResult>;
