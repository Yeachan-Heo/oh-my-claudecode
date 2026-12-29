import { type VerifyTree } from './schema.js';
export type Verdict = 'passed' | 'failed' | 'evidence_unavailable' | 'not_applicable';
/** The part of a vitest JSON report (`--reporter=json`) that the check reads. */
export interface VitestReport {
    testResults?: Array<{
        name?: string;
        status?: string;
        assertionResults?: Array<{
            title?: string;
            fullName?: string;
            status?: string;
        }>;
    }>;
}
export interface LeafResult {
    /** The test reference, or `not applicable: <reason>`. */
    label: string;
    verdict: Verdict;
}
export interface NodeResult {
    id: string;
    from: string;
    to: string;
    owner: string;
    verdict: Verdict;
    leaves: LeafResult[];
}
export interface TreeResult {
    root: string;
    verdict: Verdict;
    nodes: NodeResult[];
}
export declare function combine(verdicts: readonly Verdict[]): Verdict;
/** Judges every node of a tree against a test report. Without a report, every test is unavailable. */
export declare function evaluateTree(tree: VerifyTree, report?: VitestReport): TreeResult;
/** 1 when a transition failed; 3 with `strict` when evidence is unavailable; otherwise 0. */
export declare function exitCodeFor(result: TreeResult, strict: boolean): number;
