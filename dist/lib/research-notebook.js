/**
 * Files of a research run: .omc/research/runs/<researchSessionID>/ with run.json, notebook.ipynb (nbformat 4),
 * ledger.json (research_ledger) and report.md. Every write to a run happens under the session lock of the run
 * (SessionLock on researchSessionID), so two processes can append cells to one notebook without losing entries.
 * The cell shapes follow gajae-code (MIT licence), packages/coding-agent/src/rlm/notebook.ts.
 */
import { readFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { atomicWriteJson } from './atomic-write.js';
import { resolveOmcPath } from './worktree-paths.js';
import { validatePathSegment } from '../tools/python-repl/paths.js';
/** The run folder of a research run. Throws when the run id is not a safe path segment. */
export function researchRunDir(researchSessionID) {
    validatePathSegment(researchSessionID, 'researchSessionID');
    return resolveOmcPath(join('research', 'runs', researchSessionID));
}
export const runFilePath = (runDir) => join(runDir, 'run.json');
export const notebookFilePath = (runDir) => join(runDir, 'notebook.ipynb');
export const reportFilePath = (runDir) => join(runDir, 'report.md');
export function emptyNotebook() {
    return { nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] };
}
export async function readNotebook(runDir) {
    const parsed = JSON.parse(await readFile(notebookFilePath(runDir), 'utf-8'));
    if (!Array.isArray(parsed.cells))
        throw new Error('notebook.ipynb has an unexpected shape');
    return parsed;
}
/**
 * Append one cell to the notebook of a run: read, add, write atomically. The caller holds the session lock. Nothing is
 * kept in memory between calls, because another process may append to the same notebook.
 */
export async function appendCell(runDir, cell) {
    const notebook = await readNotebook(runDir);
    notebook.cells.push(cell);
    await atomicWriteJson(notebookFilePath(runDir), notebook);
}
export async function readRun(runDir) {
    try {
        return JSON.parse(await readFile(runFilePath(runDir), 'utf-8'));
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return null;
        throw error;
    }
}
export async function writeRun(runDir, run) {
    await atomicWriteJson(runFilePath(runDir), run);
}
/**
 * Text kept in one cell: stdout, stderr, the error message and the traceback. Longer text is cut, because every later
 * call rewrites the whole notebook.
 */
const CELL_OUTPUT_MAX_CHARS = 1024 * 1024;
function capCellOutput(text) {
    if (text.length <= CELL_OUTPUT_MAX_CHARS)
        return text;
    return `${text.slice(0, CELL_OUTPUT_MAX_CHARS)}\n[truncated ${text.length - CELL_OUTPUT_MAX_CHARS} characters]`;
}
/**
 * The cell of one execution. stdout is a stream output. A failed run adds an error output. stderr of a successful run
 * is not a stream output (it would count as a failure); it stays in the cell metadata.
 */
export function executionCell(input) {
    const stdout = capCellOutput(input.stdout);
    const stderr = capCellOutput(input.stderr);
    const outputs = [];
    if (stdout.length > 0)
        outputs.push({ output_type: 'stream', name: 'stdout', text: stdout });
    if (!input.success) {
        outputs.push({
            output_type: 'error',
            ename: input.error?.name ?? 'Error',
            evalue: capCellOutput(input.error?.message ?? stderr),
            traceback: input.error?.traceback ? capCellOutput(input.error.traceback).split('\n') : [],
        });
    }
    const omc = { source: input.source };
    if (stderr.length > 0)
        omc.stderr = stderr;
    return { cell_type: 'code', id: randomUUID(), execution_count: null, metadata: { omc }, source: input.code, outputs };
}
export function timeoutCell(source, code, timeoutSeconds) {
    return executionCell({
        source,
        code,
        success: false,
        stdout: '',
        stderr: '',
        error: {
            name: 'ExecutionTimeout',
            message: `the code ran longer than ${timeoutSeconds} seconds`,
            traceback: '',
        },
    });
}
const REPORT_OUTPUT_MAX_CHARS = 4000;
/**
 * The Markdown report of a run, built from its notebook: the title and facts, the summary, then every cell with its
 * source and its output. Output longer than 4000 characters is cut. Port of gajae-code synthesizeRlmReport (MIT
 * licence), packages/coding-agent/src/rlm/report.ts. Unlike that port, a failed cell keeps its error line in the report.
 */
export function synthesizeResearchReport(input) {
    const lines = [`# ${input.title}`, '', `- Generated: ${input.generatedAt}`];
    lines.push(`- Cells executed: ${input.notebook.cells.length}`);
    if (input.dataPath !== null)
        lines.push(`- Data context: ${input.dataPath}`);
    lines.push('');
    if (input.summary.trim().length > 0)
        lines.push('## Summary', '', input.summary.trim(), '');
    lines.push('## Notebook', '');
    input.notebook.cells.forEach((cell, index) => {
        lines.push(`### Cell ${index + 1}`, '', '```python', cell.source.trimEnd(), '```', '');
        const output = cell.outputs
            .map((out) => out.output_type === 'stream' ? (out.text ?? '') : `${out.ename ?? 'Error'}: ${out.evalue ?? ''}\n`)
            .join('')
            .trimEnd();
        if (output.length > 0) {
            const shown = output.length > REPORT_OUTPUT_MAX_CHARS ? `${output.slice(0, REPORT_OUTPUT_MAX_CHARS)}\n... [truncated]` : output;
            lines.push('```', shown, '```', '');
        }
    });
    return `${lines.join('\n').trimEnd()}\n`;
}
/**
 * Cells that did not fail. A cell with an error output failed; a cell without outputs (nothing printed) succeeded.
 * Port of gajae-code countSuccessfulNotebookRuns (MIT licence), packages/coding-agent/src/rlm/complete-research-tool.ts,
 * with the stderr stream rule dropped: stderr is never a stream output here.
 */
export function countSuccessfulNotebookRuns(notebook) {
    return notebook.cells.filter((cell) => !cell.outputs.some((out) => out.output_type === 'error')).length;
}
/** Writes the run.json and an empty notebook of a new run. */
export async function createRunFiles(runDir, run) {
    await atomicWriteJson(notebookFilePath(runDir), emptyNotebook());
    await writeRun(runDir, run);
}
