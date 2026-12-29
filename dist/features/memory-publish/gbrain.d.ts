import type { PublishSink } from './drain.js';
/** One `gbrain put` may run this long before it is killed and retried. */
export declare const GBRAIN_REQUEST_TIMEOUT_MS = 30000;
/** A longer page is cut here, keeping the link to the project page. The cut is logged. */
export declare const GBRAIN_MAX_CONTENT_CHARS = 100000;
export interface GbrainCommandResult {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    /** Set when the process could not be started. */
    spawnCode?: string;
}
export type GbrainCommandRunner = (bin: string, args: string[], stdin: string) => Promise<GbrainCommandResult>;
/** A command name or an absolute path; shell syntax and relative paths are refused. */
export declare function normalizeGbrainBin(value: string): string | null;
/** A slug prefix such as `omc` or `notes/omc`: one or more slug segments, no leading or trailing slash. */
export declare function normalizeGbrainPrefix(value: string): string | null;
/** Runs one command without a shell. The page goes on stdin; output is kept up to a fixed size. The command is killed after timeoutMs. */
export declare function runGbrainCommand(bin: string, args: string[], stdin: string, timeoutMs?: number): Promise<GbrainCommandResult>;
/** The queue sink. The project page is written once per run before the first observation of the project. */
export declare function createGbrainSink(options: {
    bin: string;
    prefix: string;
    sourceId: string;
    run?: GbrainCommandRunner;
}): PublishSink;
/** The gbrain sink from the environment: `OMC_GBRAIN_BIN` (default `gbrain`), `OMC_GBRAIN_SLUG_PREFIX` (default `omc`). */
export declare function gbrainSinkFromEnv(env: NodeJS.ProcessEnv, sourceId: string): PublishSink;
