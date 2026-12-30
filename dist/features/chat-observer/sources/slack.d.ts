import type { ChatEvent, ChatSource } from '../types.js';
import { type ChatWindow } from '../windows.js';
export declare const SLACK_POLL_MS = 60000;
export type SlackFailure = 'scope_refused' | 'scope_missing' | 'scopes_unknown' | 'org_install' | 'rotating_token' | 'not_a_bot_token' | 'token_rejected' | 'channel_private' | 'channel_external' | 'channel_not_found' | 'archived' | 'not_in_channel' | 'rate_limited' | 'api_error';
export declare class SlackError extends Error {
    readonly reason: SlackFailure;
    readonly detail: Record<string, unknown>;
    constructor(reason: SlackFailure, detail?: Record<string, unknown>);
}
export interface SlackResponse {
    ok: boolean;
    status: number;
    headers: {
        get(name: string): string | null;
    };
    json(): Promise<unknown>;
}
export type SlackFetch = (url: string, init: {
    method: 'GET';
    headers: Record<string, string>;
}) => Promise<SlackResponse>;
export interface SlackChannel {
    id: string;
    name: string;
}
export interface SlackCheck {
    channels: SlackChannel[];
    botName: string;
}
/**
 * What a source has read of one channel, in epoch milliseconds: the newest top-level message and the newest message of
 * each thread. Messages at or before these times are not read again.
 */
export interface SlackChannelProgress {
    top?: number;
    /** Keyed by the thread's root timestamp. */
    threads: Record<string, number>;
}
/** Progress per channel id. */
export type SlackProgress = Record<string, SlackChannelProgress>;
/**
 * Checks the token and the channels before a source is added or a turn reads: token kind, scopes, installation, and
 * each channel's visibility and membership. Sends nothing to Slack when the token kind is already wrong.
 */
export declare function checkSlackSource(input: {
    token: string;
    channelIds: string[];
    fetch?: SlackFetch;
}): Promise<SlackCheck>;
/**
 * The events of one channel since `windowStart`: top-level messages, and each thread started inside the window with
 * its replies. A thread started before the window is not read, even when it gets replies later. `progress` is advanced
 * as events are delivered, so a message is not delivered twice in one run; the stored progress is the observer's
 * business (see SlackSource.markStored). Events go to `deliver` message by message, so a call that fails later in the
 * poll keeps the events read before it.
 */
export declare function collectThreadEvents(input: {
    token: string;
    channel: SlackChannel;
    windowStart: number;
    fetch?: SlackFetch;
    progress: SlackProgress;
    deliver: (event: ChatEvent) => void;
    log?: (message: string) => void;
}): Promise<void>;
export interface SlackSourceOptions {
    token: string;
    channels: SlackChannel[];
    windowStart: number;
    pollMs: number;
    /** The progress saved by earlier runs of this source. */
    progress: SlackProgress;
    /** Saves the stored progress; called with a copy after each window the observer stored. */
    saveProgress: (progress: SlackProgress) => void;
    fetch?: SlackFetch;
    log: (message: string) => void;
}
/**
 * Polls the channels until `stop()`. A channel that turned private, shared with another organisation, archived or was
 * deleted or no longer has the app in it is stopped for the run and not asked again: it does not hold back the live run. A rate limit waits for the time Slack gives. Other failures are logged and the
 * next turn tries again.
 *
 * Two progress records: `read` (this run, moved as events are delivered) keeps a message from being delivered twice
 * while its window is open; `stored` (moved by markStored once the observer stored the window) is what a restart
 * resumes from. A window that was never stored is read again after a restart.
 */
export declare class SlackSource implements ChatSource {
    private readonly options;
    readonly id = "slack";
    private stopped;
    private readonly abort;
    private readonly read;
    private readonly stored;
    /** Per chat or thread: the timestamps of messages delivered but not yet stored. */
    private readonly pending;
    /** Per chat or thread: the newest timestamp of a stored message. */
    private readonly storedHigh;
    constructor(options: SlackSourceOptions);
    start(onEvent: (event: ChatEvent) => void, onCaughtUp?: () => void): Promise<void>;
    /**
     * Moves the stored progress for a window the observer stored, and saves it. A message counts as read only when its
     * window is stored: while an earlier message of the same chat or thread is unstored (its write failed, or the window
     * was dropped), the progress stays just below it, so a restart reads it again.
     */
    markStored(window: ChatWindow): void;
    /** Records each delivered message as read but not yet stored, then passes the event on. */
    private track;
    stop(): Promise<void>;
    private sleep;
}
/** The window a source reads back to: its add time less `backfillDays`. */
export declare function windowStartOf(addedAtMs: number, backfillDays: number): number;
