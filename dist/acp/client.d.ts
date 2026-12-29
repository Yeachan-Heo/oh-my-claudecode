/**
 * ACP client: starts one adapter process, runs the JSON-RPC session methods over its stdio, and
 * stops the adapter's whole process group when the turn ends.
 *
 * Process-group handling follows graph/runtime/executors/command.ts (detached spawn, group kill).
 */
import { type ChildProcess } from 'node:child_process';
import type { AcpAgentSpec } from './config.js';
import { type PermissionContext } from './permissions.js';
/**
 * Environment for an adapter: the base names, the prefixes and the alias's envAllow names only. Windows env names are not case-sensitive
 * (the process env may hold `Path`), so there the names are compared upper-cased; the original key is kept.
 */
export declare function adapterEnv(envAllow: string[], env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): NodeJS.ProcessEnv;
export interface AdapterInvocation {
    command: string;
    args: string[];
    /** Passed to spawn on Windows so cmd.exe receives the already quoted command line unchanged. */
    windowsVerbatimArguments?: boolean;
}
/**
 * The directory the adapter process starts in. npx runs a built-in adapter from its working directory and reads that directory's
 * node_modules/.bin and .npmrc, so a built-in adapter starts in the home directory. A project command starts in the project. The
 * session directory goes over the protocol either way; with no project directory (doctor) the caller's default applies.
 */
export declare function adapterStartDir(spec: AcpAgentSpec, projectCwd: string | undefined, home: string): string | undefined;
/**
 * Whether `command` names a file the adapter can start: a path (relative to startDir), or a name on PATH. On win32 the PATHEXT
 * extensions count, and the extensionless name is the last candidate. `isFile` is injected for tests.
 */
export declare function programOnPath(command: string, startDir: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, isFile?: (file: string) => boolean): boolean;
/**
 * The process to spawn for an adapter. Off Windows the command and args go straight to spawn. On Windows a .cmd or .bat shim
 * (including a bare command such as npx, found through PATH and PATHEXT) runs through COMSPEC with every value quoted for it;
 * any other adapter is spawned directly with no shell (issue #6093).
 */
export declare function resolveAdapterInvocation(command: string, args: string[], platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, exists?: (file: string) => boolean, cwd?: string): AdapterInvocation;
/**
 * Stops the adapter's whole process tree. On POSIX the adapter's process group is signalled. Windows has no process group, and a
 * batch shim is started through cmd.exe: a kill of that shell leaves the adapter and its children running. There taskkill /T /F ends
 * the tree, and the plain kill of the shell is only the fallback when taskkill cannot run or fails.
 */
export declare function signalAdapter(child: ChildProcess, signal: NodeJS.Signals, platform?: NodeJS.Platform, spawnTaskkill?: (pid: number) => ChildProcess): void;
export interface OpenOptions {
    spec: AcpAgentSpec;
    cwd: string;
    env?: NodeJS.ProcessEnv;
    /** Provider credentials of this adapter only (see credentials.ts); added after the base allowlist. */
    credentials?: Record<string, string>;
    onUpdate(params: unknown): void;
    permission: PermissionContext;
    /** Limit for the spawn and the initialize handshake: the turn's timeout, so a silent adapter cannot block the start. */
    timeoutMs?: number;
}
/**
 * Rejects with ACP_TURN_TIMEOUT when the promise does not settle within ms. Undefined ms means no limit. The timer is cleared on settle.
 */
export declare function withDeadline<T>(promise: Promise<T>, ms: number | undefined, what: string): Promise<T>;
/** The error with the tail of the adapter's stderr appended, when the error came from the adapter stream and the tail is not empty. */
export declare function withAdapterStderr(error: unknown, stderr: string): unknown;
export declare class AcpConnection {
    private readonly child;
    private readonly peer;
    private readonly gate;
    readonly protocolVersion: number;
    readonly loadSession: boolean;
    private readonly stderrOf;
    /** The config options of the latest session result, read only when the agent has no session/set_model. */
    private configOptions;
    private constructor();
    static open(options: OpenOptions): Promise<AcpConnection>;
    get pid(): number | undefined;
    /** Stops the adapter's process group at once, without waiting: for a signal handler, which cannot await. */
    stopNow(): void;
    newSession(cwd: string): Promise<string>;
    /**
     * Continues an agent session from an earlier turn: session/resume on protocol v2, session/load on v1 when the
     * agent advertises loadSession. Any other agent cannot continue it, and the error says so.
     */
    resumeSession(sessionId: string, cwd: string): Promise<string>;
    /** Reply text of one prompt turn; resolves with the stop reason when the turn ends. */
    prompt(sessionId: string, text: string): Promise<string>;
    /**
     * session/set_model. An agent without that method (OpenCode 2) gets the model as its model config option, when the session offered one.
     * A model the agent rejects is an error; it is not retried with the other method.
     */
    setModel(sessionId: string, modelId: string): Promise<void>;
    /** Notification: the adapter answers the turn with stopReason "cancelled". Held permission requests are cancelled too. */
    cancel(sessionId: string): void;
    /** Kills the adapter's process group and waits for the leader to exit. Safe to call twice. */
    close(): Promise<void>;
    get stderr(): string;
}
