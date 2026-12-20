/**
 * Realtime Lark events from `lark-cli event consume <event type>`: one process per app, one JSON event per stdout line.
 * Events go through a bounded queue, so a burst cannot start more than `concurrency` handlers, and an event beyond the
 * waiting capacity is dropped and counted.
 */

import { spawn, type ChildProcess } from "child_process";
import { createInterface } from "readline";
import type { FeishuMessage } from "./feishu.js";

export class BoundedWorkQueue<T> {
  private readonly waiting: T[] = [];
  private active = 0;
  private droppedCount = 0;
  private maxActiveSeen = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(
    private readonly options: {
      concurrency: number;
      capacity: number;
      run: (item: T) => Promise<void>;
      onError?: (error: unknown) => void;
    },
  ) {}

  /** Items refused because the waiting list was full. */
  get dropped(): number {
    return this.droppedCount;
  }

  /** The most handlers that ran at the same time. */
  get maxActive(): number {
    return this.maxActiveSeen;
  }

  /** Queues an item; false when it was dropped. */
  push(item: T): boolean {
    if (this.waiting.length >= this.options.capacity) {
      this.droppedCount++;
      return false;
    }
    this.waiting.push(item);
    this.pump();
    return true;
  }

  /** Resolves once nothing waits and nothing runs. */
  idle(): Promise<void> {
    if (this.active === 0 && this.waiting.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private pump(): void {
    while (this.active < this.options.concurrency && this.waiting.length > 0) {
      const item = this.waiting.shift() as T;
      this.active++;
      this.maxActiveSeen = Math.max(this.maxActiveSeen, this.active);
      this.options
        .run(item)
        .catch((error: unknown) => {
          this.options.onError?.(error);
        })
        .finally(() => {
          this.active--;
          this.pump();
          if (this.active === 0 && this.waiting.length === 0) {
            const waiters = this.idleWaiters;
            this.idleWaiters = [];
            for (const resolve of waiters) resolve();
          }
        });
    }
  }
}

export interface LarkConsumerHandle {
  child: ChildProcess;
  /** Resolves with the exit code once the process has closed its output */
  closed: Promise<number | null>;
  stop(): void;
}

/**
 * Starts one `lark-cli event consume` process. Each stdout line is a JSON event; a line that is not JSON is reported and
 * skipped. The process writes nothing to stdin and its stderr is not read, so a noisy CLI cannot block the daemon.
 */
export function startLarkEventConsumer(options: {
  command: string;
  args: string[];
  onEvent: (event: unknown) => void;
  onError?: (error: unknown) => void;
}): LarkConsumerHandle {
  const child = spawn(options.command, options.args, { stdio: ["ignore", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      options.onError?.(new Error("lark-cli printed a line that is not JSON"));
      return;
    }
    // A handler that throws must not end the reading: the error is reported and the next line is read
    try {
      options.onEvent(event);
    } catch (error) {
      options.onError?.(error);
    }
  });
  child.on("error", (error) => options.onError?.(error));
  const closed = new Promise<number | null>((resolve) => {
    child.on("close", (code) => resolve(code));
  });
  return { child, closed, stop: () => void child.kill() };
}

/** The Lark `im.message.receive_v1` event as the message shape the reply listener reads; undefined for any other event. */
export function feishuMessageFromEvent(event: unknown): FeishuMessage | undefined {
  const payload = event as {
    header?: { event_type?: unknown };
    event?: {
      sender?: { sender_id?: { open_id?: unknown }; sender_type?: unknown };
      message?: {
        message_id?: unknown;
        chat_id?: unknown;
        message_type?: unknown;
        content?: unknown;
        create_time?: unknown;
        parent_id?: unknown;
        mentions?: unknown;
      };
    };
  };
  if (payload.header?.event_type !== "im.message.receive_v1") return undefined;
  const message = payload.event?.message;
  const openId = payload.event?.sender?.sender_id?.open_id;
  if (!message || typeof message.message_id !== "string" || typeof message.chat_id !== "string" || typeof openId !== "string") {
    return undefined;
  }
  return {
    message_id: message.message_id,
    msg_type: typeof message.message_type === "string" ? message.message_type : "",
    create_time: typeof message.create_time === "string" ? message.create_time : "",
    chat_id: message.chat_id,
    sender: { id: openId, sender_type: typeof payload.event?.sender?.sender_type === "string" ? payload.event.sender.sender_type : undefined },
    body: typeof message.content === "string" ? { content: message.content } : undefined,
    parent_id: typeof message.parent_id === "string" ? message.parent_id : undefined,
    mentions: Array.isArray(message.mentions) ? message.mentions : undefined,
  };
}
