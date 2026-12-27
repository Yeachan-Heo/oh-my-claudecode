/**
 * The connector's inbound buffer: one JSON line per platform reply, numbered in arrival order. The file is the durable
 * record, so replies that arrive while the agent is off wait here until the agent reads them after its cursor.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFileSync } from "../lib/atomic-write.js";

/** Past this many replies the buffer drops the oldest ones, down to KEPT_RECORDS. An agent that far behind loses them. */
export const MAX_BUFFERED_RECORDS = 10_000;
export const KEPT_RECORDS = 5_000;

/** One reply as the agent reads it. reply_to_message_id is the id of the platform message it answers. */
export interface InboundRecord {
  seq: number;
  platform: string;
  chat: string;
  reply_to_message_id?: string;
  sender: string;
  sender_id: string;
  text: string;
}

/** A record before the buffer numbers it. */
export type NewInboundRecord = Omit<InboundRecord, "seq">;

export interface InboundBuffer {
  /** Names this buffer. A new buffer numbers its records from 1 again, so a reader must tell buffers apart by this id. */
  readonly id: string;
  /** Stores the record under the next sequence number and wakes any long poll. */
  append(record: NewInboundRecord): InboundRecord;
  /** Records with a sequence number above `seq`, oldest first, at most `limit`. */
  after(seq: number, limit: number): InboundRecord[];
  /** Resolves when a record above `seq` exists, when the wait ends, or when the signal aborts. */
  waitAfter(seq: number, waitMs: number, signal: AbortSignal): Promise<void>;
}

/** The line as a JSON object, or undefined when it does not parse (a record cut short by a crash). */
function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function createInboundBuffer(file: string): InboundBuffer {
  const records: InboundRecord[] = [];
  let bufferId: string | undefined;
  const text = existsSync(file) ? readFileSync(file, "utf-8") : "";
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const item = parseLine(line);
    if (item === undefined) continue;
    if (typeof item.buffer === "string") bufferId ??= item.buffer;
    else if (typeof item.seq === "number") records.push(item as unknown as InboundRecord);
  }
  // A last line cut short has no newline; the next line starts after one, so it does not join the cut line.
  let lineOpen = text !== "" && !text.endsWith("\n");
  const write = (line: string): void => {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${lineOpen ? "\n" : ""}${line}\n`, { mode: 0o600 });
    lineOpen = false;
  };
  if (bufferId === undefined) {
    // A new file, or one written before buffers had ids: the id is a header line, so it survives a restart.
    bufferId = randomUUID();
    write(JSON.stringify({ buffer: bufferId }));
  }
  const id: string = bufferId;
  const compact = (): void => {
    if (records.length <= MAX_BUFFERED_RECORDS) return;
    records.splice(0, records.length - KEPT_RECORDS);
    const lines = [{ buffer: id }, ...records].map((line) => `${JSON.stringify(line)}\n`);
    try {
      atomicWriteFileSync(file, lines.join(""));
      lineOpen = false;
    } catch {
      // The record is already stored: the longer file stays and the next start compacts it.
    }
  };
  compact();
  const waiters = new Set<() => void>();
  const wake = (): void => {
    for (const waiter of [...waiters]) waiter();
  };

  return {
    id,
    append(record) {
      const numbered: InboundRecord = { seq: (records[records.length - 1]?.seq ?? 0) + 1, ...record };
      write(JSON.stringify(numbered));
      records.push(numbered);
      compact();
      wake();
      return numbered;
    },
    after(seq, limit) {
      return records.filter((record) => record.seq > seq).slice(0, limit);
    },
    waitAfter(seq, waitMs, signal) {
      if (signal.aborted || records.some((record) => record.seq > seq)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          waiters.delete(check);
          resolve();
        };
        const check = (): void => {
          if (records.some((record) => record.seq > seq)) done();
        };
        const timer = setTimeout(done, waitMs);
        waiters.add(check);
        signal.addEventListener("abort", done, { once: true });
      });
    },
  };
}
