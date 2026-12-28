/**
 * Repository recap facts for `omc repo-recap collect` and the repo-recap skill.
 *
 * Reads open PRs, open issues, recent releases and recently merged PRs through
 * the gh CLI (read-only) and classifies open PRs. Rendering to Markdown is the
 * skill's job; this module reports facts and classes only.
 *
 * Size bands, the review and problem thresholds, the 50% file-overlap rule and
 * the three-PR cluster rule are ported from rtk's repo-recap skill
 * (`.claude/skills/repo-recap/SKILL.md`, Apache-2.0).
 */
export interface GhExecResult {
    status: number | null;
    stdout: string;
    stderr: string;
}
/** Runs `gh` with the given arguments. Injected so tests can stand in for gh. */
export type GhRunner = (args: string[], cwd: string) => GhExecResult;
export declare const defaultGhRunner: GhRunner;
export type PrSize = 'XS' | 'S' | 'M' | 'L' | 'XL';
/** XS <50, S 50-199, M 200-499, L 500-1000, XL >1000 additions. */
export declare function prSizeLabel(additions: number): PrSize;
export interface OpenPr {
    number: number;
    title: string;
    author: string;
    createdAt: string;
    url: string;
    additions: number;
    changedFiles: number;
    reviewDecision: string | null;
    isDraft: boolean;
    /** Changed file paths, used only for the overlap rule. */
    files: string[];
}
export type PrCategory = 'own' | 'reviewable' | 'problematic';
export interface ClassifiedPr extends Omit<OpenPr, 'files'> {
    size: PrSize;
    category: PrCategory;
    problems: string[];
    /** Numbers of open PRs sharing more than half of the smaller PR's files. */
    overlaps: number[];
}
export interface ClusterEntry {
    author: string;
    count: number;
    /** PR numbers, smallest additions first (suggested review order). */
    numbers: number[];
}
export interface PrClassification {
    prs: ClassifiedPr[];
    clusters: ClusterEntry[];
}
/**
 * Classifies open PRs. `own` PRs are those by an own author; every other PR is
 * `problematic` when it breaks a limit, requests changes or overlaps another
 * open PR, and `reviewable` otherwise. Input order is kept.
 */
export declare function classifyPrs(prs: OpenPr[], ownAuthors: ReadonlySet<string>): PrClassification;
export interface RepoRef {
    nameWithOwner: string;
    url: string;
}
export interface IssueItem {
    number: number;
    title: string;
    author: string;
    createdAt: string;
    url: string;
    labels: string[];
    assignees: string[];
}
export interface ReleaseItem {
    tagName: string;
    name: string;
    publishedAt: string;
    isPrerelease: boolean;
}
export interface MergedPrItem {
    number: number;
    title: string;
    author: string;
    mergedAt: string;
    url: string;
}
export interface OwnAuthors {
    source: 'collaborators' | 'merged-authors';
    logins: string[];
    /** Set when the collaborators list was unavailable and the fallback was used. */
    note?: string;
}
export interface RepoRecapData {
    repo: RepoRef;
    pullRequests: PrClassification;
    issues: IssueItem[];
    releases: ReleaseItem[];
    mergedPullRequests: MergedPrItem[];
    ownAuthors: OwnAuthors;
    /** A list that reached its gh limit: its count is a floor, not the total. */
    truncated: {
        openPullRequests: boolean;
        openIssues: boolean;
    };
    /** Set when the repository has issues turned off: issues is then empty and gh was not asked for them. */
    issuesDisabled?: boolean;
}
export type RepoRecapResult = {
    ok: true;
    data: RepoRecapData;
} | {
    ok: false;
    reason: string;
};
export interface RepoRecapOptions {
    cwd: string;
    /** `owner/repo`; defaults to the repository of `cwd`. */
    repo?: string;
}
/** Reads the recap through gh. Any failed or unparsable call stops the run with its reason. */
export declare function collectRepoRecap(options: RepoRecapOptions, runner?: GhRunner): RepoRecapResult;
