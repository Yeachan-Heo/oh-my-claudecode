/**
 * gh calls for the instruction PR. Arguments go through an array (no shell); answers are JSON.
 */
export interface PrComment {
    /** Login of the author, or an empty string when GitHub has none. */
    author: string;
    body: string;
}
export interface InstructionPr {
    number: number;
    /** The sha of the PR's head commit when the PR was last looked at. */
    headRefOid: string;
}
/**
 * The instruction branch's PRs in `state`, from this repository only. `--head` matches the branch name in every fork
 * too, so a fork PR with the same branch name is left out.
 */
export declare function listPrs(root: string, state: 'open' | 'closed'): InstructionPr[];
export declare function listPrComments(root: string, number: number): PrComment[];
export declare function commentOnPr(root: string, number: number, body: string): void;
export declare function createPr(root: string, base: string, title: string, body: string): void;
export declare function editPrBody(root: string, number: number, body: string): void;
