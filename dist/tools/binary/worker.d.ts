/**
 * Client of the Ghidra worker (scripts/binary/ghidra_worker.py). The worker is one Python process that reads a JSON request
 * per line and writes one JSON reply per line. Requests run one at a time. A worker that exits, or that runs past a request's
 * timeout, is stopped; the request in progress rejects, and the next request starts a new worker. Nothing is kept in the
 * worker between requests (see the script), so a new worker answers the next request the same way.
 */
/** The Ghidra install, read from GHIDRA_INSTALL_DIR (the variable pyghidra reads too). */
export declare const GHIDRA_INSTALL_ENV = "GHIDRA_INSTALL_DIR";
/**
 * The worker script: <package root>/scripts/binary/ghidra_worker.py. This module is in src/tools/binary (three levels below the
 * root) or, in the bundled bridge script, in bridge/ (one level below the root).
 */
export declare function ghidraWorkerScriptPath(): string;
/** The install directory, or the error that names the variable to set. */
export declare function ghidraInstallDir(env: NodeJS.ProcessEnv): string;
export interface GhidraWorkerOptions {
    /** The worker script. Default: ghidraWorkerScriptPath(). Tests pass a fake. */
    script?: string;
    /** The Python interpreter. Default: python3. */
    python?: string;
    /** The environment of the worker and the source of GHIDRA_INSTALL_DIR. Default: process.env. */
    env?: NodeJS.ProcessEnv;
}
export declare class GhidraWorker {
    private readonly options;
    private child;
    private current;
    private nextId;
    private queue;
    constructor(options?: GhidraWorkerOptions);
    /** Sends one request and resolves with the value of its reply. Requests wait for the ones before them. */
    request(op: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    /** Stops the worker. The next request starts a new one. */
    stop(): void;
    private send;
    private start;
    private onLine;
    /** Rejects the request in progress, if any. */
    private fail;
    private kill;
}
