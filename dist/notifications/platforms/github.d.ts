/**
 * GitHub channel: answers the requests that GitHub notifications bring (mentions, review requests and assignments)
 * with one headless Claude run per route, and posts the answer as an issue or pull request comment.
 *
 * The design follows qwen-code's GitHub channel (Apache-2.0): docs/design/2026-11-16-managed-channel-github-adapter.md
 * and 2026-11-24-github-channel-failure-receipt-scope.md. No code is copied. GitHub is reached through the `gh`
 * command, so the login and its tokens stay in gh.
 */
import { type DeliveryResult } from "../delivery-claims.js";
/** A reply segment, in UTF-8 bytes. 48 KiB is at most 49 152 characters, under GitHub's 65 536-character comment cap. */
export declare const REPLY_SEGMENT_BYTES: number;
/** Posted once for an explicit request that failed on every attempt. */
export declare const ERROR_COMMENT = "OMC could not answer this request after three attempts. The channel log has the failure.";
export interface GithubChannelOptions {
    /** GitHub login the bot answers to. A request names it as `@<botLogin>`. */
    botLogin: string;
    /** Logins whose requests are answered. Empty: none. Compared case-insensitively. */
    allowedLogins: readonly string[];
    /** Root of the omc state. Channel files live under `<stateRoot>/channels/github/<botLogin>`. */
    stateRoot: string;
    /** Working directory of the claude runs */
    cwd: string;
    /** The claude command: `claude` in production, a stub in tests */
    claudeCommand: string;
    /** The gh command: `gh` in production, a stub in tests */
    ghCommand: string;
    /** Tools a run may use without asking. Widened only by configuration; default Read, Grep, Glob. */
    allowedTools?: readonly string[];
    /** Aborting stops the channel: the run in progress is killed, and its request stays undecided for the next poll. */
    signal?: AbortSignal;
}
/** What one request came to. Requests that were already decided in an earlier poll produce no decision. */
export type ChannelDecision = {
    routeKey: string;
    key: string;
    outcome: "answered";
    segments: number;
} | {
    routeKey: string;
    key: string;
    outcome: "failed";
    attempts: number;
    error: string;
    errorComment: DeliveryResult;
} | {
    routeKey: string;
    key: string;
    outcome: "skipped";
    reason: "machine_author" | "not_addressed" | "sender_not_allowed" | "no_request_event" | "no_sender" | "own_account";
} | {
    routeKey: string;
    key: string;
    outcome: "send_unknown";
    error?: string;
}
/** A reply or error comment for this request is already on record: an earlier poll posted it and stopped before saving the key. */
 | {
    routeKey: string;
    key: string;
    outcome: "already_answered";
}
/** The thread failed on every attempt in this poll; it stays unread, and a later poll tries it again while it is in the window. */
 | {
    routeKey: string;
    key: string;
    outcome: "thread_failed";
    attempts: number;
    error: string;
}
/** A stored answer was dropped without being posted: its thread held the window past ANSWER_HOLD_MS, or the poll did not decide its request. */
 | {
    key: string;
    outcome: "answer_dropped";
    reason: "hold_expired" | "not_listed";
};
/**
 * Splits text into segments of at most `maxBytes` UTF-8 bytes, never inside a character. Empty text has no segments.
 */
export declare function splitReply(text: string, maxBytes?: number): string[];
/** True when `text` names `login` as `@login`, case-insensitively, not as part of a longer name. */
export declare function mentionsLogin(text: string, login: string): boolean;
/**
 * One poll, under a file lock on the account: lists the notifications since the window, read ones too, decides each request
 * once, and marks each thread read after its requests are decided. The first poll starts at the connect time, so an
 * old backlog is not answered.
 */
export declare function pollGithubOnce(options: GithubChannelOptions): Promise<ChannelDecision[]>;
/** Polls until `signal` aborts. A failed poll is logged and tried again at the next interval. */
export declare function runGithubChannel(options: GithubChannelOptions, intervalMs: number, signal: AbortSignal, log: (line: string) => void): Promise<void>;
