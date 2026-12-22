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
  /** Resolves with the exit code once the process has closed its output (null when it was ended by a signal) */
  closed: Promise<number | null>;
  /** Ends the process with SIGTERM */
  stop(): void;
}

/**
 * Starts one `lark-cli event consume` process. Each stdout line is a JSON event; a line that is not JSON is reported and
 * skipped. The process keeps its stdin open: lark-cli ends an unbounded consume when stdin reaches EOF, so the pipe lives
 * until the consumer is stopped or the daemon exits. Each stderr line goes to `onStderr`; the caller redacts it.
 */
export function startLarkEventConsumer(options: {
  command: string;
  args: string[];
  onEvent: (event: unknown) => void;
  onError?: (error: unknown) => void;
  onStderr?: (line: string) => void;
}): LarkConsumerHandle {
  const child = spawn(options.command, options.args, { stdio: ["pipe", "pipe", "pipe"] });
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
  const errorLines = createInterface({ input: child.stderr });
  errorLines.on("line", (line) => {
    if (line.trim() !== "") options.onStderr?.(line);
  });
  child.on("error", (error) => options.onError?.(error));
  const closed = new Promise<number | null>((resolve) => {
    child.on("close", (code) => resolve(code));
  });
  return { child, closed, stop: () => void child.kill("SIGTERM") };
}

/**
 * lark-cli renders each mention of the text as `@<name>`. The mentioned names are removed here, as the `@_user_N` keys are
 * removed from the history, so the reply reads as the text the user typed: "@Bot approve" is "approve".
 */
function stripMentionNames(content: string, mentions: unknown): string {
  let text = content;
  for (const mention of Array.isArray(mentions) ? mentions : []) {
    const name = (mention as { name?: unknown } | null)?.name;
    if (typeof name === "string" && name !== "") text = text.split(`@${name}`).join("");
  }
  return text.trim();
}

/**
 * The `im.message.receive_v1` line of `lark-cli event consume` as the message shape the reply listener reads; undefined for
 * any other line. The line is the flat ImMessageReceiveOutput of lark-cli v1.0.101: `content` is the rendered text of the
 * message, `reply_to` the parent message and `mentions[].id` the mentioned open_id.
 */
export function feishuMessageFromEvent(event: unknown): FeishuMessage | undefined {
  const line = event as {
    type?: unknown;
    message_id?: unknown;
    chat_id?: unknown;
    message_type?: unknown;
    create_time?: unknown;
    sender_id?: unknown;
    sender_type?: unknown;
    reply_to?: unknown;
    content?: unknown;
    mentions?: unknown;
  };
  if (line.type !== "im.message.receive_v1") return undefined;
  if (typeof line.message_id !== "string" || typeof line.chat_id !== "string" || typeof line.sender_id !== "string") {
    return undefined;
  }
  return {
    message_id: line.message_id,
    msg_type: typeof line.message_type === "string" ? line.message_type : "",
    create_time: typeof line.create_time === "string" ? line.create_time : "",
    chat_id: line.chat_id,
    sender: { id: line.sender_id, sender_type: typeof line.sender_type === "string" ? line.sender_type : undefined },
    // The reply path parses the JSON body of a text message, so the rendered text is wrapped in that shape
    body: typeof line.content === "string" ? { content: JSON.stringify({ text: stripMentionNames(line.content, line.mentions) }) } : undefined,
    parent_id: typeof line.reply_to === "string" && line.reply_to !== "" ? line.reply_to : undefined,
    mentions: Array.isArray(line.mentions) ? line.mentions : undefined,
  };
}
