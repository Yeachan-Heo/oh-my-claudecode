/**
 * Wiki Merge
 *
 * Alias merging for graph mode. `propose` lists likely duplicate pages with their evidence;
 * `apply` merges the pairs listed in `approved`, and needs OMC_WIKI_HISTORY=1.
 * Merges are never automatic.
 */
export interface WikiMergeProposal {
    a: string;
    b: string;
    evidence: string[];
    confidence: 'high' | 'medium' | 'low';
}
export interface WikiMergePair {
    a: string;
    b: string;
}
export type WikiMergeInput = {
    op: 'propose';
} | {
    op: 'apply';
    approved: WikiMergePair[];
};
/** Run a merge operation on a wiki root. Throws with the reason when it cannot run. */
export declare function runWikiMerge(root: string, input: WikiMergeInput): string;
