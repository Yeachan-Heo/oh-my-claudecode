/**
 * X (Twitter) mention adapter for reply routing. It reads the mentions of the bot account and posts the answers as
 * replies. A mention from the owner's allowFrom runs `claude -p` in the owner's working directory, with the owner's
 * settings and session. Every other run is isolated: no tools, no settings, no hooks, no slash commands, no session kept
 * on disk, and the text goes on stdin with its `@` neutralized. Guest mode (off by default) lets other authors ask such
 * a run, a few times a day per author. The access token is sent only to the API and never logged.
 */
import type { XRefresh, XReplyConfig } from "./types.js";
export interface XPollOptions {
    /** API base, for example https://api.x.com (a local fake server in tests) */
    apiBase: string;
    /** Numeric id of the bot account */
    botUserId: string;
    /** OAuth2 user access token with tweet.read, tweet.write, users.read and offline.access; used until the state holds a renewed pair */
    accessToken: string;
    /** Renews the access token after a 401. X's user tokens live about 2 hours; undefined only logs a 401. */
    refresh: XRefresh | undefined;
    /** Numeric author ids whose mentions are answered with full tools in the owner's working directory */
    allowFrom: string[];
    /** Maximum reads of the mentions endpoint per day */
    dailyReadLimit: number;
    /** Guest mode: mentions from other authors run an isolated agent that has no tools */
    guests: {
        enabled: boolean;
        perAuthorPerDay: number;
    };
    /** Counters, the last seen mention id and the agent session of each author */
    stateFile: string;
    /** Working directory of the owner's agent runs */
    ownerCwd: string;
    /** The Claude Code command: `claude` in production, a stub in tests */
    claudeCommand: string;
    /** Provider credentials of the agent runs, taken from the daemon's environment; no other child gets them */
    agentCredentials?: Record<string, string>;
    now: () => Date;
    /** Receives why an agent run failed. The daemon's stdout and stderr are discarded, so this is the only record. */
    log: (message: string) => void;
}
/**
 * One poll: reads new mentions of the bot account, answers the allowed ones, and (when guests are on) the others
 * within their daily count. The state is written after each mention, so a failure does not repeat an answer.
 */
export declare function pollXMentions(options: XPollOptions): Promise<void>;
/**
 * Read `notifications.reply.x`. Undefined unless enabled. An enabled adapter needs allowFrom, so no author is
 * trusted by default; the access token is validated for presence only and is never echoed in an error.
 */
export declare function parseXReplyConfig(raw: unknown): XReplyConfig | undefined;
