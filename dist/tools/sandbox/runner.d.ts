/**
 * Runs one program of the sandbox tools in a child process of the project. python and node read the program from stdin (`-`).
 * bash gets it as an argument (`-c`) and its stdin is closed: a command that reads stdin cannot take the rest of a program.
 * The child leads a process group of its own, so a timeout ends everything it started.
 */
export type SandboxLanguage = 'python' | 'node' | 'bash';
export declare const RUN_TIMEOUT_MS = 30000;
export interface RunResult {
    stdout: string;
    stderr: string;
    /** null when the process ended on a signal. */
    exitCode: number | null;
    timedOut: boolean;
    /** True when a stream was longer than STREAM_MAX_BYTES and was cut. */
    cut: boolean;
}
/**
 * Runs `code` in the project directory and resolves with its output, or rejects when the process cannot start. `extraEnv` is added
 * to the environment of the child.
 */
export declare function runProgram(language: SandboxLanguage, code: string, workingDirectory?: string, extraEnv?: Record<string, string>): Promise<RunResult>;
