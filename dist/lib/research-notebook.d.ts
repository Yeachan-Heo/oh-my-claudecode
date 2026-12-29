/**
 * Files of a research run: .omc/research/runs/<researchSessionID>/ with run.json, notebook.ipynb (nbformat 4),
 * ledger.json (research_ledger) and report.md. Every write to a run happens under the session lock of the run
 * (SessionLock on researchSessionID), so two processes can append cells to one notebook without losing entries.
 * The cell shapes follow gajae-code (MIT licence), packages/coding-agent/src/rlm/notebook.ts.
 */
export type ResearchRunStatus = 'active' | 'incomplete' | 'closed';
export interface ResearchRun {
    researchSessionID: string;
    title: string;
    goal: string;
    dataPath: string | null;
    status: ResearchRunStatus;
    createdAt: string;
    updatedAt: string;
}
export interface NotebookOutput {
    output_type: 'stream' | 'error';
    name?: string;
    text?: string;
    ename?: string;
    evalue?: string;
    traceback?: string[];
}
export interface NotebookCell {
    cell_type: 'code';
    id: string;
    execution_count: null;
    metadata: Record<string, unknown>;
    source: string;
    outputs: NotebookOutput[];
}
export interface NotebookDocument {
    nbformat: 4;
    nbformat_minor: 5;
    metadata: Record<string, unknown>;
    cells: NotebookCell[];
}
/** The run folder of a research run. Throws when the run id is not a safe path segment. */
export declare function researchRunDir(researchSessionID: string): string;
export declare const runFilePath: (runDir: string) => string;
export declare const notebookFilePath: (runDir: string) => string;
export declare const reportFilePath: (runDir: string) => string;
export declare function emptyNotebook(): NotebookDocument;
export declare function readNotebook(runDir: string): Promise<NotebookDocument>;
/**
 * Append one cell to the notebook of a run: read, add, write atomically. The caller holds the session lock. Nothing is
 * kept in memory between calls, because another process may append to the same notebook.
 */
export declare function appendCell(runDir: string, cell: NotebookCell): Promise<void>;
export declare function readRun(runDir: string): Promise<ResearchRun | null>;
export declare function writeRun(runDir: string, run: ResearchRun): Promise<void>;
/** One execution of code: python_repl or research_exec. */
export interface ExecutionRecord {
    source: 'python_repl' | 'research_exec';
    code: string;
    success: boolean;
    stdout: string;
    stderr: string;
    error: {
        name: string;
        message: string;
        traceback: string;
    } | null;
}
/**
 * The cell of one execution. stdout is a stream output. A failed run adds an error output. stderr of a successful run
 * is not a stream output (it would count as a failure); it stays in the cell metadata.
 */
export declare function executionCell(input: ExecutionRecord): NotebookCell;
export declare function timeoutCell(source: ExecutionRecord['source'], code: string, timeoutSeconds: number): NotebookCell;
export interface ResearchReportInput {
    title: string;
    summary: string;
    notebook: NotebookDocument;
    dataPath: string | null;
    generatedAt: string;
}
/**
 * The Markdown report of a run, built from its notebook: the title and facts, the summary, then every cell with its
 * source and its output. Output longer than 4000 characters is cut. Port of gajae-code synthesizeRlmReport (MIT
 * licence), packages/coding-agent/src/rlm/report.ts. Unlike that port, a failed cell keeps its error line in the report.
 */
export declare function synthesizeResearchReport(input: ResearchReportInput): string;
/**
 * Cells that did not fail. A cell with an error output failed; a cell without outputs (nothing printed) succeeded.
 * Port of gajae-code countSuccessfulNotebookRuns (MIT licence), packages/coding-agent/src/rlm/complete-research-tool.ts,
 * with the stderr stream rule dropped: stderr is never a stream output here.
 */
export declare function countSuccessfulNotebookRuns(notebook: NotebookDocument): number;
/** Writes the run.json and an empty notebook of a new run. */
export declare function createRunFiles(runDir: string, run: ResearchRun): Promise<void>;
