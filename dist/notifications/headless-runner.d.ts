/**
 * Headless mode for a channel route: each event runs `claude --print` once, in one session per route. The first event
 * of a route starts its session with a uuid derived from the route key; later events resume it. Nobody answers a
 * permission prompt in this mode, so prompts are refused, and the run may use only the read-only tools unless the
 * configuration widens the list.
 */
export declare const DEFAULT_ALLOWED_TOOLS: readonly string[];
export interface HeadlessRunOptions {
    /** Key of the route, for example `owner/repo#issue:12`. One session per key. */
    routeKey: string;
    prompt: string;
    cwd: string;
    /** JSON map of route key to session id for the routes whose session was started */
    sessionsFile: string;
    /** The Claude Code command: `claude` in production, a stub in tests */
    claudeCommand: string;
    /** Tools the run may use without asking. Widened only by configuration. */
    allowedTools?: readonly string[];
}
export type HeadlessRunResult = {
    ok: true;
    exitCode: 0;
    stdout: string;
} | {
    ok: false;
    exitCode: number | null;
    error: string;
};
/** A uuid derived from the route key, so the same route always names the same session. */
export declare function routeSessionId(routeKey: string): string;
/**
 * Runs one event of a route. The session is recorded before the run, so a run that stops midway leaves the next
 * event resuming it. A first run that fails leaves no record, because that session never started. If that record cannot be
 * removed, the promise rejects with both errors.
 *
 * Throws before any run for an unreadable sessions file or a tool name that is empty or contains a comma.
 */
export declare function runHeadlessTurn(options: HeadlessRunOptions): Promise<HeadlessRunResult>;
