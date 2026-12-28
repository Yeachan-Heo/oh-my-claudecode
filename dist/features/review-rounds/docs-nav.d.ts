export type ReviewProfile = 'docs-nav' | 'full';
/** A change qualifies only with fewer changed lines (added plus removed) than this. */
export declare const NAV_MAX_CHANGED_LINES = 25;
export declare const DEFAULT_NAV_GLOBS: string[];
/** OMC_REVIEW_NAV_GLOBS: comma-separated globs; unset or empty means the default. */
export declare function navGlobsSetting(): string[];
export interface ClassifyOptions {
    /** The repository root: the diff paths are relative to it. */
    cwd: string;
    globs: readonly string[];
}
/** The profile of a single-file git diff. Any problem reading the file or the diff gives full. */
export declare function classifyNavDiff(diff: string, options: ClassifyOptions): ReviewProfile;
