export interface ServeOptions {
    port: number;
    env?: NodeJS.ProcessEnv;
    /** Working directory of the sessions. Default: the process working directory. */
    cwd?: string;
    /** How long a finished run stays readable and an idle named session stays open. Default: 10 minutes. */
    retentionMs?: number;
}
export interface ServeHandle {
    host: string;
    port: number;
    close(): Promise<void>;
}
/** Starts the server. Throws AcpError when the switch is off or OMC_SERVE_TOKEN is not set. */
export declare function startServe(options: ServeOptions): Promise<ServeHandle>;
