export interface PublishOptions {
    roundDir: string;
    pr: number;
    repo: string;
    contextPath: string;
    /** SHA-256 of the context file as prepare returned it. */
    digest: string;
    ledgerPath: string;
    /** Footer fields: the OMC version and the digest of the skill text. */
    omcVersion: string;
    skillDigest: string;
    now?: Date;
}
export interface PublishResult {
    code: 0 | 1;
    lines: string[];
}
/**
 * Secret-like names split in two: those outside logs/ refuse a publish, those in logs/ are only reported, since logs are not posted.
 * `scan` and `publish` both use this split.
 */
export declare function secretFindings(names: readonly string[]): {
    refusing: string[];
    warnings: string[];
};
/**
 * The comment body: the report, the evidence block when there is one, then a footer naming the verified head,
 * the OMC version and the skill digest.
 */
export declare function commentBody(report: string, headSha: string, omcVersion: string, skillDigest: string, evidence?: string): string;
export declare function publishRound(options: PublishOptions): Promise<PublishResult>;
