import type { ChatEvent, ChatSource } from './types.js';
import { type ChatWindow, type WindowOptions } from './windows.js';
export interface ChatObserverOptions {
    /** Names the source in log lines. */
    sourceId: string;
    windows: WindowOptions;
    /** Keep one-to-one chats; off by default. */
    includeDirect: boolean;
    /** Keep only these chat ids; empty keeps every chat. */
    onlyChats: string[];
    /** Takes one handed-over window: extraction and the wiki write. Runs one window at a time; a throw means it is not written. */
    handle: (window: ChatWindow) => Promise<void>;
    log: (message: string) => void;
    now?: () => number;
    /** Every window of this observer is a history read, as a replay file is (see RunOptions.replay). */
    replay?: boolean;
    /** Wait before a failed write is tried again; it doubles after each failure. Defaults to RETRY_BASE_MS. */
    retryBaseMs?: number;
    /** Waits this many milliseconds before a retry; a timer by default. Tests replace it to read the waits. */
    wait?: (ms: number) => Promise<void>;
}
/** How a source's events reach the observer, given to runSource. */
export interface RunOptions {
    /**
     * A history read: the event time is the clock, and no window is refused or skipped for the queue, since the source
     * has the events stored already. It lasts until the source reports that its history is read (see runSource). Without
     * it the events are live: the wall clock is used and the queue limits apply.
     */
    replay?: boolean;
    /** Called with each window once it is written. A window whose write failed is not reported here. */
    onStored?: (window: ChatWindow) => void;
    /** How often a live run checks the open windows; defaults to TICK_MS. */
    tickMs?: number;
}
/**
 * Feeds chat events into windows and hands the windows to `handle` one at a time. Nothing is kept about a window
 * once it is written. A window whose write fails is tried again, up to MAX_WRITE_ATTEMPTS times in all, with the reason
 * logged each time and a wait that doubles after each failure; a live window the queue cannot take in time is skipped
 * and logged.
 */
export declare class ChatObserver {
    private readonly options;
    private readonly collector;
    private readonly queue;
    private readonly clock;
    /**
     * The latest time the observer was given by a live event or a tick. The live queue is timed on it. A history read does
     * not move it: its event times can be far in the past.
     */
    private lastSeen;
    private pumping;
    private idleWaiters;
    private abandonedCount;
    /** Keys of the chats and threads whose open window was opened by a history read: handed over as a history read too. */
    private readonly historyKeys;
    constructor(options: ChatObserverOptions);
    /** Windows dropped after their last failed write. */
    get abandoned(): number;
    /** Add one event, after the direct-chat and chat-list filters. A chat without a known name is not written. */
    accept(event: ChatEvent, now?: number, run?: RunOptions): void;
    /** Check the open windows against the clock. Call this every few seconds while a live source runs. */
    tick(now?: number, run?: RunOptions): void;
    /**
     * Check only the open window of one chat or thread, at the event time of an event about to be added. A history read
     * uses this, so an event from one thread does not close the window of its channel.
     */
    tickKey(key: string, now: number, run?: RunOptions): void;
    /**
     * Called once a history read has delivered its history. The windows quiet on the wall clock are handed over now, as
     * history reads. The windows still open stay open, and their later hand-over is a history read too, so the live queue
     * limit does not refuse them.
     */
    catchUp(run: RunOptions): void;
    /** Hand over every open window, for a clean shutdown. */
    drain(run?: RunOptions): void;
    /** Resolves once the queue is empty and no window is being handled. */
    settle(): Promise<void>;
    private moveLastSeen;
    private deliveryOf;
    private enqueue;
    private kick;
    private pump;
}
/**
 * Runs a source until it stops (Ctrl+C or SIGTERM stops it). A live run checks the open windows every few seconds on
 * the wall clock. A history run (`replay`) takes the clock from each event instead, so a backfill closes its windows
 * as the chat did; when the source reports that its history is read (the `onCaughtUp` callback), the quiet windows are
 * handed over as history (see ChatObserver.catchUp), the run becomes live and the wall clock takes over. The windows still
 * open at the end are handed over once.
 */
export declare function runSource(source: ChatSource, observer: ChatObserver, run?: RunOptions): Promise<void>;
/** Replays events in file order: the clock is the event time, and every window closes as the chat would close it. */
export declare function replayEvents(events: ChatEvent[], observer: ChatObserver): Promise<void>;
