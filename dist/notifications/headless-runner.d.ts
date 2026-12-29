/**
 * Headless mode for a channel route: each event runs `claude --print` once. The first event of a route starts a session
 * with a random uuid and records it together with the directory it ran in; later events in that directory resume it.
 * Nobody answers a permission prompt in this mode, so prompts are refused. The run gets only the tools it is given:
 * no MCP servers and no user-level settings are loaded. File attachments are off, so an `@path` in a prompt is text.
 */
export declare const DEFAULT_ALLOWED_TOOLS: readonly string[];
/** A tool as `--tools` names it: a plain name, with no pattern and no list separator. */
export declare const TOOL_NAME: RegExp;
/**
 * Provider credentials, endpoints and model names a `claude` run needs when it is not logged in with OAuth. They are kept out of the
 * daemon environment (see takeProviderAuthEnv) and given to the runs only.
 */
export declare const PROVIDER_AUTH_ENV: readonly string[];
export interface HeadlessRunOptions {
    /** Key of the route, for example `owner/repo#issue:12`. One session per key. */
    routeKey: string;
    prompt: string;
    /** Directory the run starts in. A session is resumed only from the directory it was started in. */
    cwd: string;
    /** JSON map of route key to the session the route resumes */
    sessionsFile: string;
    /** The Claude Code command: `claude` in production, a stub in tests */
    claudeCommand: string;
    /**
     * Tools the run may use without asking, by name. Read, Grep and Glob read only inside `cwd`. An empty list gives the run
     * no tools, no MCP servers, no skills or commands and no user, project or local settings. Widened only by configuration.
     */
    allowedTools?: readonly string[];
    /** Text appended to the system prompt of the run, for example the channel memory. Omitted when empty. */
    appendSystemPrompt?: string;
    /** Added to the environment of the run, over the inherited one. */
    env?: Record<string, string>;
    /** Aborting kills the run. An aborted run records no session and forgets none. */
    signal?: AbortSignal;
}
export type HeadlessRunResult = {
    ok: true;
    exitCode: 0;
    stdout: string;
} | {
    ok: false;
    aborted: true;
} | {
    ok: false;
    aborted: false;
    exitCode: number | null;
    error: string;
};
/**
 * Runs one event of a route. A new session gets a random uuid and is recorded once its run succeeds, so a failed
 * first run leaves no record and the next event starts over with a new uuid. A resumed session whose run fails is
 * forgotten too: the next event starts a new session instead of retrying one that may no longer exist.
 * If the record of a failed session cannot be removed, the promise rejects with both errors. A finished run whose session
 * cannot be recorded still gives its answer, with a warning.
 *
 * Throws before any run for an unreadable sessions file or a tool entry that is not a plain tool name: a pattern such as
 * Bash(git log:*) is refused, because `--tools` takes names only.
 */
export declare function runHeadlessTurn(options: HeadlessRunOptions): Promise<HeadlessRunResult>;
/**
 * Moves the provider credentials out of `env` and returns them. The daemon calls it once at start, so its other child
 * processes do not inherit them; the persona runs get them through HeadlessRunOptions.env.
 */
export declare function takeProviderAuthEnv(env?: NodeJS.ProcessEnv): Record<string, string>;
