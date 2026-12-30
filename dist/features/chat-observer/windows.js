import { CONVERSATION_GAP_MS, DEFAULT_MAX_AGE_MS, DEFAULT_MAX_LINES, DEFAULT_QUIET_MS } from './constants.js';
export const DEFAULT_WINDOW_OPTIONS = {
    quietMs: DEFAULT_QUIET_MS,
    maxLines: DEFAULT_MAX_LINES,
    maxAgeMs: DEFAULT_MAX_AGE_MS,
    conversationGapMs: CONVERSATION_GAP_MS,
};
export function windowKey(event) {
    return JSON.stringify([event.chatId, event.thread ?? null]);
}
/** A window key is [chatId, thread]; a thread window has a thread. */
function isThreadKey(key) {
    return JSON.parse(key)[1] !== null;
}
export class WindowCollector {
    options;
    states = new Map();
    constructor(options) {
        this.options = options;
    }
    /** Apply one event. Returns the windows that must be handed over now. */
    add(event, now) {
        const key = windowKey(event);
        const state = this.stateOf(key);
        switch (event.kind) {
            case 'message':
                return this.addMessage(event, now, key, state);
            case 'edit':
                this.edit(event, now, state);
                return [];
            case 'unsend':
                this.unsend(event, state);
                return [];
            case 'reaction':
                this.react(event, now, state);
                return [];
            case 'unreaction':
                this.unreact(event, state);
                return [];
            default:
                return [];
        }
    }
    /** Hand over the windows whose chat has gone quiet or that are too old. */
    tick(now) {
        const handed = [];
        for (const [key, state] of this.states) {
            if (state.open && state.lastAt !== null && (now - state.lastAt >= this.options.quietMs || now - state.open.openedAt >= this.options.maxAgeMs)) {
                handed.push(this.handOver(state));
            }
            // A closed thread that has been quiet for a conversation gap is forgotten; a chat keeps its conversation number.
            if (!state.open && isThreadKey(key) && (state.lastAt === null || now - state.lastAt >= this.options.conversationGapMs)) {
                this.states.delete(key);
            }
        }
        return handed;
    }
    /** Hand over the open window of one chat or thread if it has gone quiet or is too old at `now`; other chats are left alone. */
    tickKey(key, now) {
        const state = this.states.get(key);
        if (!state?.open || state.lastAt === null)
            return [];
        if (now - state.lastAt >= this.options.quietMs || now - state.open.openedAt >= this.options.maxAgeMs)
            return [this.handOver(state)];
        return [];
    }
    /** Hand over every open window, for a clean shutdown. */
    drain() {
        const handed = [];
        for (const state of this.states.values()) {
            if (state.open && state.open.lines.length > 0)
                handed.push(this.handOver(state));
            else
                state.open = null;
        }
        return handed;
    }
    /** The keys of the chats and threads that have an open window. */
    openKeys() {
        return [...this.states].filter(([, state]) => state.open !== null).map(([key]) => key);
    }
    /** Whether the chat or thread has an open window. */
    isOpen(key) {
        return Boolean(this.states.get(key)?.open);
    }
    stateOf(key) {
        let state = this.states.get(key);
        if (!state) {
            state = { open: null, conversation: 1, lastAt: null };
            this.states.set(key, state);
        }
        return state;
    }
    addMessage(event, now, key, state) {
        if (!state.open) {
            if (state.lastAt !== null && now - state.lastAt >= this.options.conversationGapMs)
                state.conversation += 1;
            state.open = {
                key,
                chatId: event.chatId,
                chatName: event.chatName,
                thread: event.thread,
                direct: event.direct,
                conversation: state.conversation,
                openedAt: now,
                lines: [],
            };
        }
        state.open.lines.push({ id: event.id, ts: event.ts, author: event.author, kind: 'message', text: event.text });
        state.lastAt = now;
        if (state.open.lines.length >= this.options.maxLines)
            return [this.handOver(state)];
        return [];
    }
    edit(event, now, state) {
        const line = state.open?.lines.find(candidate => candidate.kind === 'message' && candidate.id === event.targetId);
        if (!line)
            return;
        line.text = event.text;
        state.lastAt = now;
    }
    unsend(event, state) {
        const open = state.open;
        // Without a target there is no message to remove; the open window stays as it is.
        if (!open || event.targetId === undefined)
            return;
        // The message goes, and so do the tapbacks on it.
        open.lines = open.lines.filter(line => line.id !== event.targetId && line.targetId !== event.targetId);
        if (open.lines.length === 0)
            state.open = null;
    }
    react(event, now, state) {
        const open = state.open;
        if (!open || !open.lines.some(line => line.kind === 'message' && line.id === event.targetId))
            return;
        open.lines.push({ id: event.id, ts: event.ts, author: event.author, kind: 'reaction', text: event.text, targetId: event.targetId });
        state.lastAt = now;
    }
    unreact(event, state) {
        const open = state.open;
        if (!open)
            return;
        open.lines = open.lines.filter(line => !(line.kind === 'reaction'
            && line.targetId === event.targetId && line.author === event.author && line.text === event.text));
    }
    handOver(state) {
        const window = state.open;
        state.open = null;
        return window;
    }
}
export const LIVE_DELIVERY = { replay: false };
/**
 * Handed-over windows waiting for the model. A full queue refuses the newest live window; an old live window is skipped.
 * A live window goes ahead of the history reads still waiting (see nextIndex).
 */
export class WindowQueue {
    limit;
    maxWaitMs;
    log;
    items = [];
    constructor(limit, maxWaitMs, log) {
        this.limit = limit;
        this.maxWaitMs = maxWaitMs;
        this.log = log;
    }
    get size() {
        return this.items.length;
    }
    push(window, now, delivery = LIVE_DELIVERY) {
        // Only live windows count against the limit; a history read is never refused.
        if (!delivery.replay && this.items.filter(item => !item.delivery.replay).length >= this.limit) {
            this.log('skipped a window: the queue is full');
            return false;
        }
        this.items.push({ window, queuedAt: now, delivery, attempts: 0 });
        return true;
    }
    /** Puts back a window whose write failed. It goes to the end and is never refused for the limit. */
    retry(entry, now) {
        this.items.push({ ...entry, queuedAt: now, attempts: entry.attempts + 1 });
    }
    take(now) {
        for (;;) {
            const index = this.nextIndex();
            if (index < 0)
                return undefined;
            const [item] = this.items.splice(index, 1);
            if (!item.delivery.replay && now - item.queuedAt > this.maxWaitMs) {
                this.log('skipped a window that waited too long for the model');
                continue;
            }
            return item;
        }
    }
    /**
     * The index of the window to write next. A live window goes before the history reads queued ahead of it, unless an
     * earlier queued window of its chat is still waiting: the windows of one chat are written in the order they were
     * queued. Otherwise the oldest window goes.
     */
    nextIndex() {
        if (this.items.length === 0)
            return -1;
        const chats = new Set();
        for (let index = 0; index < this.items.length; index += 1) {
            const item = this.items[index];
            const chat = item.window.chatId;
            if (chats.has(chat))
                continue;
            chats.add(chat);
            if (!item.delivery.replay)
                return index;
        }
        return 0;
    }
}
