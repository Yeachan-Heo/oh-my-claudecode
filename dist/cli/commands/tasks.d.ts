import { type AdoFlags } from '../../features/ado-sync/command.js';
export interface TasksOptions {
    /** export: overwrite a TODO.md that is not in OMC list format. */
    force?: boolean;
    session?: string;
    agent?: string;
    json?: boolean;
    cwd?: string;
    processEnv?: NodeJS.ProcessEnv;
    settings?: unknown;
    /** events tail: the checkpoint to read after (default 0). */
    since?: string;
    /** events tail: at most this many records per read (1 to 10000, default 1000). */
    limit?: string;
    /** events serve: the loopback port (0 picks a free one, default 0). */
    port?: string;
    /** events tail: keep reading new records every second. */
    follow?: boolean;
    /** events tail with follow: stop once this stream ends. */
    exitOnStdinEof?: boolean;
    /** The stream exitOnStdinEof watches (default: process.stdin). */
    stdin?: NodeJS.ReadableStream;
    /** Where events tail and export write their records (default: process.stdout, awaiting drain on backpressure). */
    write?: (text: string) => unknown;
    /** The flags of omc tasks ado (the sync with Azure DevOps). */
    ado?: AdoFlags;
}
export interface TasksResult {
    code: number;
    stdout: string;
    stderr?: string;
}
/** With no words, prints the task lists of one session as text or JSON. With a word, runs the edit, import or export it names. */
export declare function tasksCommand(argv: string[], options?: TasksOptions): Promise<TasksResult>;
