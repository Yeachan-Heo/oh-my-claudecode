export interface ServeOptions {
    port: number;
    env?: NodeJS.ProcessEnv;
    /** Working directory of the sessions. Default: the process working directory. */
    cwd?: string;
    /** Timers for keep-alive comments and jobs. Default: the process timers. */
    scheduler?: Scheduler;
    /** How long a finished run stays readable and an idle named session stays open. Default: 10 minutes. */
    retentionMs?: number;
}
export interface ServeHandle {
    host: string;
    port: number;
    close(): Promise<void>;
}
/** The timers the server uses. Tests replace them with a clock they advance by hand. */
export interface Scheduler {
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
}
/** Starts the server. Throws AcpError when the switch is off or OMC_SERVE_TOKEN is not set. */
export declare function startServe(options: ServeOptions): Promise<ServeHandle>;
