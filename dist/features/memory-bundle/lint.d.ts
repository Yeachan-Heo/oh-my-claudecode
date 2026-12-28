export type LintCode = 'index_missing' | 'okf_version' | 'frontmatter' | 'staging' | 'edited_since_export' | 'index_listing' | 'drift' | 'bad_id' | 'duplicate_id';
export interface LintIssue {
    code: LintCode;
    severity: 'critical' | 'warning';
    path: string;
    message: string;
}
export interface LintResult {
    issues: LintIssue[];
    /** 0 clean, 1 warnings only, 2 a critical issue or, with strict, any warning. */
    code: 0 | 1 | 2;
}
export declare function lintBundle(files: Map<string, string>, options?: {
    strict?: boolean;
}): LintResult;
