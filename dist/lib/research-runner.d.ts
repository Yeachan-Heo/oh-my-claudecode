/**
 * One persistent Python interpreter per research run, for research_exec. The code runs outside the python_repl sandbox
 * with the project root as working directory, and keeps its namespace until the run ends, the time limit kills the
 * process, or the server stops. Protocol: one JSON line per request and per reply (scripts/research_runner.py).
 */
export interface RunnerError {
    name: string;
    message: string;
    traceback: string;
}
export interface RunnerReply {
    id: number;
    success: boolean;
    stdout: string;
    stderr: string;
    error: RunnerError | null;
}
/** The code ran past its time limit. The process has been killed. */
export declare class ResearchRunnerTimeoutError extends Error {
    readonly timeoutMs: number;
    constructor(timeoutMs: number);
}
/**
 * The reply of the code passed the size limit. The process has been killed, so its state is lost. The reply arrives as
 * one line, so the limit is checked while the line is received, before the server buffers all of it.
 */
export declare class ResearchRunnerOutputError extends Error {
    readonly limitBytes: number;
    constructor(limitBytes: number);
}
/** No Python interpreter could be started. */
export declare class ResearchRunnerStartError extends Error {
    constructor(message: string);
}
/**
 * Path of scripts/research_runner.py. The package root is two levels above this module in src/lib and dist/lib, and one
 * level above the bridge/ bundle, so both places are tried.
 */
export declare function getResearchRunnerScriptPath(): string;
/**
 * The project's .venv interpreter when it exists. Otherwise `python` from PATH on Windows, where the python.org install
 * has python.exe and python3 is often a Store stub, and `python3` elsewhere.
 */
export declare function resolveResearchPython(projectRoot: string): string;
/**
 * Run `code` in the interpreter of the run, starting it on first use. Rejects with ResearchRunnerTimeoutError when the
 * code runs past `timeoutMs`; the process is killed in that case and the next call starts a new interpreter.
 */
export declare function executeInResearchRunner(researchSessionID: string, projectRoot: string, code: string, timeoutMs: number): Promise<RunnerReply>;
/** Stop the interpreter of a run and wait until the process has exited. */
export declare function stopResearchRunner(researchSessionID: string): Promise<void>;
/** Stop every interpreter. Used when the server closes. */
export declare function stopAllResearchRunners(): Promise<void>;
