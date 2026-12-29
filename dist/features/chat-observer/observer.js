import { setTimeout as delay } from 'node:timers/promises';
import { MAX_WRITE_ATTEMPTS, QUEUE_LIMIT, QUEUE_MAX_WAIT_MS, RETRY_BASE_MS, TICK_MS } from './constants.js';
import { WindowCollector, WindowQueue, windowKey } from './windows.js';
/**
 * Feeds chat events into windows and hands the windows to `handle` one at a time. Nothing is kept about a window
 * once it is written. A window whose write fails is tried again, up to MAX_WRITE_ATTEMPTS times in all, with the reason
 * logged each time and a wait that doubles after each failure; a live window the queue cannot take in time is skipped
 * and logged.
 */
export class ChatObserver {
    options;
    collector;
    queue;
    clock;
    /**
     * The latest time the observer was given by a live event or a tick. The live queue is timed on it. A history read does
     * not move it: its event times can be far in the past.
     */
    lastSeen;
    pumping = false;
    idleWaiters = [];
    abandonedCount = 0;
    /** Keys of the chats and threads whose open window was opened by a history read: handed over as a history read too. */
    historyKeys = new Set();
    constructor(options) {
        this.options = options;
        this.collector = new WindowCollector(options.windows);
        this.clock = options.now ?? Date.now;
        this.lastSeen = this.clock();
        this.queue = new WindowQueue(QUEUE_LIMIT, QUEUE_MAX_WAIT_MS, message => options.log(`${options.sourceId}: ${message}`));
    }
    /** Windows dropped after their last failed write. */
    get abandoned() {
        return this.abandonedCount;
    }
    /** Add one event, after the direct-chat and chat-list filters. A chat without a known name is not written. */
    accept(event, now = this.clock(), run = {}) {
        const delivery = this.deliveryOf(run);
        this.moveLastSeen(now, delivery);
        if (event.direct && !this.options.includeDirect)
            return;
        if (!event.chatName) {
            this.options.log(`${this.options.sourceId}: skipped a chat with no known name`);
            return;
        }
        if (this.options.onlyChats.length > 0 && !this.options.onlyChats.includes(event.chatId))
            return;
        const key = windowKey(event);
        // A live event that finds no open window starts a live window, even where a history window was closed by an unsend.
        if (!delivery.replay && !this.collector.isOpen(key))
            this.historyKeys.delete(key);
        // A window a history event opens stays a history read until it is handed over, also when a live tick closes it.
        if (delivery.replay)
            this.historyKeys.add(key);
        this.enqueue(this.collector.add(event, now), now, delivery);
    }
    /** Check the open windows against the clock. Call this every few seconds while a live source runs. */
    tick(now = this.clock(), run = {}) {
        this.lastSeen = now;
        this.enqueue(this.collector.tick(now), now, this.deliveryOf(run));
    }
    /**
     * Check only the open window of one chat or thread, at the event time of an event about to be added. A history read
     * uses this, so an event from one thread does not close the window of its channel.
     */
    tickKey(key, now, run = {}) {
        const delivery = this.deliveryOf(run);
        this.moveLastSeen(now, delivery);
        this.enqueue(this.collector.tickKey(key, now), now, delivery);
    }
    /**
     * Called once a history read has delivered its history. The windows quiet on the wall clock are handed over now, as
     * history reads. The windows still open stay open, and their later hand-over is a history read too, so the live queue
     * limit does not refuse them.
     */
    catchUp(run) {
        this.tick(this.clock(), run);
        for (const key of this.collector.openKeys())
            this.historyKeys.add(key);
    }
    /** Hand over every open window, for a clean shutdown. */
    drain(run = {}) {
        this.enqueue(this.collector.drain(), this.lastSeen, this.deliveryOf(run));
    }
    /** Resolves once the queue is empty and no window is being handled. */
    async settle() {
        while (this.pumping) {
            await new Promise(resolve => {
                this.idleWaiters.push(resolve);
            });
        }
    }
    moveLastSeen(now, delivery) {
        if (!delivery.replay)
            this.lastSeen = now;
    }
    deliveryOf(run) {
        return { replay: this.options.replay === true || run.replay === true, onStored: run.onStored };
    }
    enqueue(windows, now, delivery) {
        if (windows.length === 0)
            return;
        for (const window of windows) {
            const historic = this.historyKeys.delete(window.key);
            this.queue.push(window, now, { replay: delivery.replay || historic, onStored: delivery.onStored });
        }
        this.kick();
    }
    kick() {
        if (this.pumping)
            return;
        this.pumping = true;
        void this.pump();
    }
    async pump() {
        try {
            for (;;) {
                const entry = this.queue.take(this.lastSeen);
                if (!entry)
                    return;
                try {
                    await this.options.handle(entry.window);
                }
                catch (error) {
                    const reason = error instanceof Error ? error.message : String(error);
                    if (entry.attempts + 1 < MAX_WRITE_ATTEMPTS) {
                        const wait = (this.options.retryBaseMs ?? RETRY_BASE_MS) * 2 ** entry.attempts;
                        this.queue.retry(entry, this.lastSeen);
                        this.options.log(`${this.options.sourceId}: a window was not written, it is tried again in ${wait} ms: ${reason}`);
                        // The pump waits too: a failed write usually means the model cannot be reached for any window.
                        await (this.options.wait ?? delay)(wait);
                    }
                    else {
                        this.abandonedCount += 1;
                        this.options.log(`${this.options.sourceId}: a window was not written after ${MAX_WRITE_ATTEMPTS} tries: ${reason}`);
                    }
                    continue;
                }
                try {
                    entry.delivery.onStored?.(entry.window);
                }
                catch (error) {
                    this.options.log(`${this.options.sourceId}: the source was not told of a written window: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        }
        finally {
            // Cleared before any other code runs, so an event that arrives now starts a new pump.
            this.pumping = false;
            const waiters = this.idleWaiters;
            this.idleWaiters = [];
            for (const wake of waiters)
                wake();
        }
    }
}
/**
 * Runs a source until it stops (Ctrl+C or SIGTERM stops it). A live run checks the open windows every few seconds on
 * the wall clock. A history run (`replay`) takes the clock from each event instead, so a backfill closes its windows
 * as the chat did; when the source reports that its history is read (the `onCaughtUp` callback), the quiet windows are
 * handed over as history (see ChatObserver.catchUp), the run becomes live and the wall clock takes over. The windows still
 * open at the end are handed over once.
 */
export async function runSource(source, observer, run = {}) {
    let history = run.replay === true;
    const live = { ...run, replay: false };
    const past = { ...run, replay: true };
    const timer = setInterval(() => {
        if (!history)
            observer.tick(undefined, live);
    }, run.tickMs ?? TICK_MS);
    const stop = () => {
        void source.stop();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const deliver = (event) => {
        // An event the source flags as history is one even after the run went live (see ChatEvent.history).
        if (history || event.history) {
            observer.tickKey(windowKey(event), event.ts, past);
            observer.accept(event, event.ts, past);
        }
        else {
            observer.accept(event, undefined, live);
        }
    };
    try {
        await source.start(deliver, () => {
            if (history)
                observer.catchUp(run);
            history = false;
        });
    }
    finally {
        clearInterval(timer);
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        observer.drain(history ? run : live);
        await observer.settle();
    }
}
/** Replays events in file order: the clock is the event time, and every window closes as the chat would close it. */
export async function replayEvents(events, observer) {
    for (const event of events) {
        // A message outside a thread closes every window the file has moved past; a thread reply closes only its own window.
        if (event.thread === undefined)
            observer.tick(event.ts);
        else
            observer.tickKey(windowKey(event), event.ts);
        observer.accept(event, event.ts);
    }
    observer.drain();
    await observer.settle();
}
