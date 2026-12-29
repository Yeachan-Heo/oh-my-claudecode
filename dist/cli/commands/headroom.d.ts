/**
 * `omc headroom` runs the Headroom proxy (`headroom proxy`) as a detached process on the loopback
 * interface, for Claude Code sessions started with `omc --headroom`.
 *
 *   omc headroom start [--port <P>]   start the proxy (default port 8787), wait for GET /health
 *   omc headroom stop                 stop the proxy and remove its pidfile
 *   omc headroom status               print `running 127.0.0.1:<P>` or `stopped`
 *
 * The pid and the port live in `getGlobalOmcStatePath('headroom', 'proxy.json')`. A pidfile counts
 * only while its pid is a headroom `proxy` on the recorded port (command line), and `status` and the
 * launch also require GET /health. On Windows a pid whose command line cannot be read is left as it is:
 * nothing is signalled, the pidfile stays, and the command fails with the reason. The child gets
 * HEADROOM_BEACON=off unless OMC_HEADROOM_BEACON=on.
 * No credential is read or written here.
 */
import { Command } from 'commander';
export declare const HEADROOM_DEFAULT_PORT = 8787;
declare const HEADROOM_MODES: readonly ["cache", "token"];
export type HeadroomMode = (typeof HEADROOM_MODES)[number];
export interface HeadroomProxyState {
    pid: number;
    port: number;
}
export declare function isValidPort(value: unknown): value is number;
export declare function headroomStatePath(): string;
export declare function readHeadroomState(): HeadroomProxyState | null;
export declare function isProcessAlive(pid: number): boolean;
/**
 * Splits a Windows command line into tokens: whitespace separates them, and a double-quoted run stays one
 * token without its quotes. Backslashes are kept as written; the checks read flags and values only.
 */
export declare function splitWindowsCommandLine(line: string): string[];
/** OMC_HEADROOM_MODE: `cache` (default) or `token`; null when the value is neither. */
export declare function headroomMode(env: NodeJS.ProcessEnv): HeadroomMode | null;
export declare function headroomStartCommand(options: {
    port?: string;
}, env?: NodeJS.ProcessEnv): Promise<number>;
/**
 * `omc doctor headroom`: warnings only, exit code 0. Prints one line per finding: `ok` or `warn`.
 */
export declare function doctorHeadroomCommand(env?: NodeJS.ProcessEnv): number;
export declare function headroomStopCommand(): number;
export declare function headroomStatusCommand(): Promise<number>;
export type HeadroomLaunchResolution = {
    ok: true;
    env: Record<string, string>;
    notice: string;
} | {
    ok: false;
    message: string;
};
/**
 * Decide whether `omc --headroom` may start, and which variables route the session through the
 * proxy. Refusals are one sentence each. The user and project settings files are checked too;
 * projectDir is the project the session starts in. The proxy port comes from the running proxy's
 * pidfile, and the proxy must be verified and answer GET /health.
 */
export declare function resolveHeadroomLaunch(env: NodeJS.ProcessEnv, projectDir?: string): Promise<HeadroomLaunchResolution>;
/**
 * Register the Headroom MCP server in the project scope. Without --write the command is printed only;
 * with --write it runs `claude mcp add`. MCP tools load deferred under the default tool search.
 */
export declare function headroomSetupMcpCommand(options: {
    write?: boolean;
}): number;
export declare function headroomCommand(): Command;
export {};
