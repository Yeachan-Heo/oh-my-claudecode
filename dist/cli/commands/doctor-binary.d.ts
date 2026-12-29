/**
 * `omc doctor binary`: checks what the binary tools need: a Ghidra install (GHIDRA_INSTALL_DIR), a JDK (javac) and pyghidra.
 * It runs only these checks; no binary is analyzed. The exit code is 1 when a check fails.
 */
export interface BinaryCheck {
    id: 'ghidra' | 'jdk' | 'pyghidra';
    ok: boolean;
    message: string;
}
/** Runs a command with its arguments, in env when given; true when it exits with status 0. */
export type ProbeRun = (command: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<boolean>;
export declare const runProbe: ProbeRun;
/**
 * The pyghidra check's program. `python3 -c` puts the working directory ('') on sys.path; dropping it keeps a
 * repository's pyghidra.py from being imported.
 */
export declare const PYGHIDRA_PROBE_SCRIPT = "import sys; sys.path[:] = [p for p in sys.path if p]; import pyghidra";
/** The three checks, in order: Ghidra, the JDK, pyghidra. */
export declare function diagnoseBinary(env: NodeJS.ProcessEnv, run?: ProbeRun): Promise<BinaryCheck[]>;
/** `omc doctor binary`: prints the checks and returns the exit code: 0 when all pass, 1 when one fails. */
export declare function doctorBinaryCommand(options: {
    json?: boolean;
}, env?: NodeJS.ProcessEnv, run?: ProbeRun): Promise<number>;
