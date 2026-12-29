import type { ChatEvent } from './types.js';
/**
 * Groups chat events into windows, the unit the model reads. Rules follow the windowing of the claude-mem iMessage
 * observer (docs/imessage-group-observer.md, Apache-2.0): a window is handed over after the chat is quiet for a
 * while, when it holds enough lines, or when it is old enough; a long silence starts a new conversation.
 * Edits, unsends and tapbacks change only the window that is still open. The collector is pure and takes the clock as
 * an argument, so tests drive it without timers.
 */
export interface WindowOptions {
    /** Hand a window over once its chat has been quiet this long. */
    quietMs: number;
    /** Hand a window over once it holds this many lines. */
    maxLines: number;
    /** Hand a window over once its first line is this old. */
    maxAgeMs: number;
    /** A silence this long ends a conversation. */
    conversationGapMs: number;
}
export declare const DEFAULT_WINDOW_OPTIONS: WindowOptions;
export interface WindowLine {
    id: string;
    ts: number;
    author: string;
    kind: 'message' | 'reaction';
    text: string;
    /** For a reaction: the message it is on. */
    targetId?: string;
}
export interface ChatWindow {
    /** Identifies the chat and, for Slack, the thread. */
    key: string;
    chatId: string;
    chatName: string;
    thread?: string;
    direct: boolean;
    /** 1-based number of the conversation this window belongs to inside its chat. */
    conversation: number;
    /** Clock time when the window was opened. */
    openedAt: number;
    lines: WindowLine[];
}
export declare function windowKey(event: Pick<ChatEvent, 'chatId' | 'thread'>): string;
export declare class WindowCollector {
    private readonly options;
    private readonly states;
    constructor(options: WindowOptions);
    /** Apply one event. Returns the windows that must be handed over now. */
    add(event: ChatEvent, now: number): ChatWindow[];
    /** Hand over the windows whose chat has gone quiet or that are too old. */
    tick(now: number): ChatWindow[];
    /** Hand over the open window of one chat or thread if it has gone quiet or is too old at `now`; other chats are left alone. */
    tickKey(key: string, now: number): ChatWindow[];
    /** Hand over every open window, for a clean shutdown. */
    drain(): ChatWindow[];
    /** The keys of the chats and threads that have an open window. */
    openKeys(): string[];
    /** Whether the chat or thread has an open window. */
    isOpen(key: string): boolean;
    private stateOf;
    private addMessage;
    private edit;
    private unsend;
    private react;
    private unreact;
    private handOver;
}
/** How a window is handed over: a live window keeps the queue's limits, a history read (replay) keeps none. */
export interface Delivery {
    replay: boolean;
    /** Called with the window once it is written. Not called when the write failed. */
    onStored?: (window: ChatWindow) => void;
}
export declare const LIVE_DELIVERY: Delivery;
export interface QueuedWindow {
    window: ChatWindow;
    queuedAt: number;
    delivery: Delivery;
    /** Writes tried before this one. */
    attempts: number;
}
/**
 * Handed-over windows waiting for the model. A full queue refuses the newest live window; an old live window is skipped.
 * A live window goes ahead of the history reads still waiting (see nextIndex).
 */
export declare class WindowQueue {
    private readonly limit;
    private readonly maxWaitMs;
    private readonly log;
    private readonly items;
    constructor(limit: number, maxWaitMs: number, log: (message: string) => void);
    get size(): number;
    push(window: ChatWindow, now: number, delivery?: Delivery): boolean;
    /** Puts back a window whose write failed. It goes to the end and is never refused for the limit. */
    retry(entry: QueuedWindow, now: number): void;
    take(now: number): QueuedWindow | undefined;
    /**
     * The index of the window to write next. A live window goes before the history reads queued ahead of it, unless an
     * earlier queued window of its chat is still waiting: the windows of one chat are written in the order they were
     * queued. Otherwise the oldest window goes.
     */
    private nextIndex;
}
