/**
 * Grouped tool output: one heading per directory and per file instead of the
 * full path on every line. Off by default; OMC_GROUPED_OUTPUT=1 turns it on
 * for the MCP search, replace and LSP tools.
 */
export interface GroupedFileEntry {
    file: string;
    body: string;
}
export declare function isGroupedOutputEnabled(): boolean;
/** The output settings of one tool call: the grouping switch and the working directory of the caller. */
export interface OutputContext {
    groupedOutput: boolean;
    cwd: string;
}
/** The output settings of this process. Calls that run here use them; a call from a shared daemon carries its own. */
export declare function currentOutputContext(): OutputContext;
/**
 * Root for relative paths: the git top level of the working directory, or the
 * working directory itself when it is not inside a repository.
 */
export declare function groupedOutputRoot(): string;
/**
 * Output layout: `Root: <root>`, then per directory `# dir/` once, and per file
 * `## name` once with all of its bodies under it. Directories and files appear
 * in the order of their first entry. A file outside the root keeps its absolute
 * path as its heading and gets no directory heading.
 */
export declare function formatGroupedFiles(entries: readonly GroupedFileEntry[], options: {
    root: string;
}): string;
