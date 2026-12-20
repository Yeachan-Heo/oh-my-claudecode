import { QUEUE_LIMIT, QUEUE_MAX_WAIT_MS, TICK_MS } from './constants.js';
import type { ChatEvent, ChatSource } from './types.js';
import { WindowCollector, WindowQueue, type ChatWindow, type WindowOptions } from './windows.js';

export interface ChatObserverOptions {
  /** Names the source in log lines. */
  sourceId: string;
  windows: WindowOptions;
  /** Keep one-to-one chats; off by default. */
  includeDirect: boolean;
  /** Keep only these chat ids; empty keeps every chat. */
  onlyChats: string[];
  /** Takes one handed-over window: extraction and the wiki write. Runs one window at a time. */
  handle: (window: ChatWindow) => Promise<void>;
  log: (message: string) => void;
  now?: () => number;
  /** A replay keeps every window: its clock is the file's, so no window waits for the model or is refused. */
  replay?: boolean;
}

/**
 * Feeds chat events into windows and hands the windows to `handle` one at a time. Nothing is kept about a window
 * once it is handed over; a window the worker cannot take in time is skipped and logged, never saved for later.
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
    const limit = options.replay ? Infinity : QUEUE_LIMIT;
    const maxWaitMs = options.replay ? Infinity : QUEUE_MAX_WAIT_MS;
    this.queue = new WindowQueue(limit, maxWaitMs, message => options.log(`${options.sourceId}: ${message}`));
  }

  /** Add one event, after the direct-chat and chat-list filters. A chat without a known name is not written. */
  accept(event: ChatEvent, now: number = this.clock()): void {
    this.lastSeen = now;
    if (!event.chatName) {
      this.options.log(`${this.options.sourceId}: skipped a chat with no known name`);
      return;
    }
    if (event.direct && !this.options.includeDirect) return;
    if (this.options.onlyChats.length > 0 && !this.options.onlyChats.includes(event.chatId)) return;
    this.enqueue(this.collector.add(event, now), now);
  }

  /** Check the open windows against the clock. Call this every few seconds while the source runs. */
  tick(now: number = this.clock()): void {
    this.lastSeen = now;
    this.enqueue(this.collector.tick(now), now);
  }

  /** Hand over every open window, for a clean shutdown. */
  drain(): void {
    this.enqueue(this.collector.drain(), this.lastSeen);
  }

  /** Resolves once the queue is empty and no window is being handled. */
  async settle(): Promise<void> {
    while (this.pumping) {
      await new Promise<void>(resolve => {
        this.idleWaiters.push(resolve);
      });
    }
  }

  private enqueue(windows: ChatWindow[], now: number): void {
    if (windows.length === 0) return;
    for (const window of windows) this.queue.push(window, now);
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
        const window = this.queue.take(this.lastSeen);
        if (!window) return;
        try {
          await this.options.handle(window);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          this.options.log(`${this.options.sourceId}: a window was not written: ${reason}`);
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
 * Runs a live source until it stops (Ctrl+C or SIGTERM stops it). Open windows are checked every few seconds, and the
 * windows still open at the end are handed over once.
 */
export async function runSource(source: ChatSource, observer: ChatObserver): Promise<void> {
  const timer = setInterval(() => observer.tick(), TICK_MS);
  const stop = (): void => {
    void source.stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await source.start(event => observer.accept(event));
  } finally {
    clearInterval(timer);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    observer.drain();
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
