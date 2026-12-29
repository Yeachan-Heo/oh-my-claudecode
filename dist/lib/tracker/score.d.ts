/**
 * Scores a draft against issues: BM25 over the title (weight 3) and the body, a weighted title overlap, frame overlap
 * with inverse-document-frequency weights that fall with the position of the frame, and matches for component,
 * version and error code. The scores are heuristics; dupcheck.ts turns them into a verdict.
 */
import type { IssueRecord } from './gh.js';
export interface Draft {
    title: string;
    body: string;
    /** Frame lines (for example `src/upload/client.py:10`), most important first. Paths in the body are added after them. */
    frames: string[];
    component?: string;
}
export interface Scored {
    issue: IssueRecord;
    bm25: number;
    titleSim: number;
    frameScore: number;
    frameHits: string[];
    component: boolean;
    version: boolean;
    errorCode: boolean;
    referenced: boolean;
    score: number;
}
export declare function tokenize(text: string): string[];
/**
 * The file part of a frame line: `src/upload/client.py:10`, `at run (src/upload/client.ts:10:3)`,
 * `at com.acme.Upload.send(Upload.java:10)` and `File "/srv/app/x.py", line 10` all give the path. A method name is
 * followed by a space or `(`, never by `:line`, so it is not taken for a file. Undefined when no file is named.
 */
export declare function framePath(frame: string): string | undefined;
/**
 * True when two paths name the same file: they are equal, or one is the other with leading directories, as
 * `/srv/app/src/x.ts` is `src/x.ts`. Whole path segments only: `reindex.js` is not `index.js`.
 */
export declare function samePath(a: string, b: string): boolean;
/** Issue and pull request numbers referenced as `#N` in a text. Code blocks and backtrace lines are not prose. */
export declare function referencedNumbers(text: string): number[];
export declare function errorCodes(text: string): Set<string>;
/** File paths with at least one directory in any text: `src/upload/client.py:10` gives `src/upload/client.py`. */
export declare function filePaths(text: string): string[];
/**
 * Scores every issue against the draft, highest score first. Issues with no shared evidence keep score 0 and stay in
 * the list, so the caller can tell "no match" from "not searched".
 */
export declare function scoreIssues(draft: Draft, issues: IssueRecord[], referenced: ReadonlySet<number>): Scored[];
/** The feature vector the logistic model of calibrate.ts reads; its order is the order of FEATURE_NAMES there. */
export declare function featureVector(scored: Scored): number[];
