import { MAX_WRITE_ATTEMPTS, QUEUE_LIMIT, QUEUE_MAX_WAIT_MS, TICK_MS } from './constants.js';
import type { ChatEvent, ChatSource } from './types.js';
import { WindowCollector, WindowQueue, type ChatWindow, type Delivery, type WindowOptions } from './windows.js';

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
}

/** How a source's events reach the observer, given to runSource. */
export interface RunOptions {
  /**
   * A history read: the event time is the clock, and no window is refused or skipped for the queue, since the source
   * has the events stored already. Without it the events are live: the wall clock is used and the queue limits apply.
   */
  replay?: boolean;
  /** Called with each window once it is written. A window whose write failed is not reported here. */
  onStored?: (window: ChatWindow) => void;
}

/**
 * Feeds chat events into windows and hands the windows to `handle` one at a time. Nothing is kept about a window
 * once it is written. A window whose write fails is tried again, up to MAX_WRITE_ATTEMPTS times in all, with the reason
 * logged each time; a live window the queue cannot take in time is skipped and logged.
 */
export class ChatObserver {
  private readonly collector: WindowCollector;
  private readonly queue: WindowQueue;
  private readonly clock: () => number;
  /** The latest time the observer was given. The queue is timed on it, so a replay and a live run use one clock. */
  private lastSeen: number;
  private pumping = false;
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly options: ChatObserverOptions) {
    this.collector = new WindowCollector(options.windows);
    this.clock = options.now ?? Date.now;
    this.lastSeen = this.clock();
    this.queue = new WindowQueue(QUEUE_LIMIT, QUEUE_MAX_WAIT_MS, message => options.log(`${options.sourceId}: ${message}`));
  }

  /** Add one event, after the direct-chat and chat-list filters. A chat without a known name is not written. */
  accept(event: ChatEvent, now: number = this.clock(), run: RunOptions = {}): void {
    this.lastSeen = now;
    if (event.direct && !this.options.includeDirect) return;
    if (!event.chatName) {
      this.options.log(`${this.options.sourceId}: skipped a chat with no known name`);
      return;
    }
    if (this.options.onlyChats.length > 0 && !this.options.onlyChats.includes(event.chatId)) return;
    this.enqueue(this.collector.add(event, now), now, this.deliveryOf(run));
  }

  /** Check the open windows against the clock. Call this every few seconds while a live source runs. */
  tick(now: number = this.clock(), run: RunOptions = {}): void {
    this.lastSeen = now;
    this.enqueue(this.collector.tick(now), now, this.deliveryOf(run));
  }

  /** Hand over every open window, for a clean shutdown. */
  drain(run: RunOptions = {}): void {
    this.enqueue(this.collector.drain(), this.lastSeen, this.deliveryOf(run));
  }

  /** Resolves once the queue is empty and no window is being handled. */
  async settle(): Promise<void> {
    while (this.pumping) {
      await new Promise<void>(resolve => {
        this.idleWaiters.push(resolve);
      });
    }
  }

  private deliveryOf(run: RunOptions): Delivery {
    return { replay: this.options.replay === true || run.replay === true, onStored: run.onStored };
  }

  private enqueue(windows: ChatWindow[], now: number, delivery: Delivery): void {
    if (windows.length === 0) return;
    for (const window of windows) this.queue.push(window, now, delivery);
    this.kick();
  }

  private kick(): void {
    if (this.pumping) return;
    this.pumping = true;
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for (;;) {
        const entry = this.queue.take(this.lastSeen);
        if (!entry) return;
        try {
          await this.options.handle(entry.window);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (entry.attempts + 1 < MAX_WRITE_ATTEMPTS) {
            this.queue.retry(entry, this.lastSeen);
            this.options.log(`${this.options.sourceId}: a window was not written, it is tried again: ${reason}`);
          } else {
            this.options.log(`${this.options.sourceId}: a window was not written after ${MAX_WRITE_ATTEMPTS} tries: ${reason}`);
          }
          continue;
        }
        try {
          entry.delivery.onStored?.(entry.window);
        } catch (error) {
          this.options.log(`${this.options.sourceId}: the source was not told of a written window: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      // Cleared before any other code runs, so an event that arrives now starts a new pump.
      this.pumping = false;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const wake of waiters) wake();
    }
  }
}

/**
 * Runs a source until it stops (Ctrl+C or SIGTERM stops it). A live run checks the open windows every few seconds on
 * the wall clock. A history run (`replay`) takes the clock from each event instead, so a backfill closes its windows
 * as the chat did. The windows still open at the end are handed over once.
 */
export async function runSource(source: ChatSource, observer: ChatObserver, run: RunOptions = {}): Promise<void> {
  const timer = run.replay ? null : setInterval(() => observer.tick(undefined, run), TICK_MS);
  const stop = (): void => {
    void source.stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const deliver = run.replay
    ? (event: ChatEvent): void => {
      observer.tick(event.ts, run);
      observer.accept(event, event.ts, run);
    }
    : (event: ChatEvent): void => observer.accept(event, undefined, run);
  try {
    await source.start(deliver);
  } finally {
    if (timer) clearInterval(timer);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    observer.drain(run);
    await observer.settle();
  }
}

/** Replays events in file order: the clock is the event time, and every window closes as the chat would close it. */
export async function replayEvents(events: ChatEvent[], observer: ChatObserver): Promise<void> {
  for (const event of events) {
    observer.tick(event.ts);
    observer.accept(event, event.ts);
  }
  observer.drain();
  await observer.settle();
}
