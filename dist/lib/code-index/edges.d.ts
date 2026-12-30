/**
 * The edges of the code index. Call edges come from identifier references matched by name (epistemic name-match): a
 * reference inside a definition is a call from that definition, a reference outside every definition (an import, a
 * top-level use) is a file-level reference. `ambiguous` is set when several definitions share the name. A Markdown
 * section that writes a name in backticks is a documented_in edge. The test gate reads the git diff, the references from
 * test files and, when coverage/lcov.info exists, its line counts.
 */
import type { Database } from 'better-sqlite3';
export interface GraphNode {
    kind: 'def' | 'file';
    name: string | null;
    path: string;
    line: number;
    endLine: number | null;
    epistemic: 'name-match';
}
export interface DocRef {
    path: string;
    line: number;
    heading: string | null;
}
export interface GraphAnswer<T> {
    op: string;
    scope: Record<string, unknown>;
    data: T;
    epistemic: 'name-match';
}
export type Evidence = {
    kind: 'changed_test';
    test: string;
} | {
    kind: 'test_map';
    test: string;
    symbol: string;
    file: string;
} | {
    kind: 'static_call';
    test: string;
    symbol: string;
} | {
    kind: 'coverage';
    file: string;
    symbol: string;
    covered: number;
};
export declare function documentedIn(root: string, db: Database, name: string): DocRef[];
/** The definitions and file-level places that refer to `name`. A recursive call is not a caller. */
export declare function callersOf(root: string, db: Database, name: string): GraphAnswer<{
    callers: GraphNode[];
    ambiguous: boolean;
    documented_in: DocRef[];
}>;
/** The definitions that the body of a definition named `name` refers to by name. */
export declare function calleesOf(db: Database, name: string): GraphAnswer<{
    callees: GraphNode[];
    ambiguous: boolean;
}>;
/**
 * Everything that reaches `name` within `depth` steps: the definitions that refer to it, and each file that refers to any
 * of them (a test file that only imports a name is reached this way too).
 */
export declare function impactOf(root: string, db: Database, name: string, depth: number): GraphAnswer<{
    nodes: GraphNode[];
    documented_in: DocRef[];
}>;
/** The test files that refer to `name` directly, or reach it within two steps. */
export declare function testsFor(root: string, db: Database, name: string): GraphAnswer<{
    tests: string[];
}>;
/**
 * The tests to run for a change: `files` when given, else the files changed against HEAD. A changed test file is a test.
 * A changed source file leads to the tests that refer to each of its definitions, to the tests that reach them within two
 * steps, and to the covered lines of those definitions in coverage/lcov.info.
 */
export declare function testGate(root: string, db: Database, files?: string[]): GraphAnswer<{
    tests: string[];
    evidence: Evidence[];
    changed: string[];
    incomplete: string | null;
}>;
/** Commits that changed the lines of the first definition named `name`, newest first, from git log -L. */
export declare function historyOf(root: string, db: Database, name: string): GraphAnswer<{
    commits: Array<{
        hash: string;
        date: string;
        subject: string;
    }>;
}>;
/**
 * Mermaid source (graph LR) of a symbol: its callers up to `depth` steps, and the definitions it calls, one step.
 * The text is for render_mermaid; the header stands alone on its line.
 */
export declare function diagramOf(db: Database, name: string, depth: number): string;
