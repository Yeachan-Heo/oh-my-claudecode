export interface ReleasePullRequest {
    number: string;
    title: string;
    author: string | null;
    headRefName: string | null;
}
export interface ReleaseNoteEntry {
    type: string;
    scope: string;
    description: string;
    prNumber: string | null;
}
export declare function getLatestTag(options?: {
    cwd?: string;
    excludeTag?: string;
    ref?: string;
}): string;
export declare function extractPullRequestNumbers(subjects: string[]): string[];
export declare function isReleasePullRequest(pr: Pick<ReleasePullRequest, 'title' | 'headRefName'>): boolean;
export declare function deriveContributorLogins(pullRequests: Array<Pick<ReleasePullRequest, 'author'>>, compareCommitAuthors: Array<string | null | undefined>): string[];
export declare function buildReleaseNoteEntriesFromPullRequests(pullRequests: ReleasePullRequest[]): ReleaseNoteEntry[];
export declare function categorizeReleaseNoteEntries(entries: ReleaseNoteEntry[]): Map<string, ReleaseNoteEntry[]>;
export declare function generateChangelog(version: string, categories: Map<string, ReleaseNoteEntry[]>, prCount: number): string;
export declare function generateReleaseBody(version: string, changelog: string, contributors: string[], prevTag: string, repoUrl?: string): string;
/**
 * Stamps `## Unreleased: <title>` headings in the MIGRATION guide with the release version.
 * Table-of-contents labels and `#unreleased-…` anchors in the same text follow; `anchors`
 * lists every old and new anchor so other files can follow too.
 */
export declare function stampUnreleasedMigrationHeadings(content: string, version: string): {
    content: string;
    anchors: Array<{
        from: string;
        to: string;
    }>;
};
/** Rewrites `MIGRATION.md#<from>)` links in another file (e.g. docs/REFERENCE.md) to the stamped anchors. */
export declare function rewriteMigrationLinks(reference: string, anchors: ReadonlyArray<{
    from: string;
    to: string;
}>): string;
