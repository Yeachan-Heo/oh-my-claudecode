/**
 * The connector's inbound buffer: one JSON line per platform reply, numbered in arrival order. The file is the durable
 * record, so replies that arrive while the agent is off wait here until the agent reads them after its cursor.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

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
  /** Stores the record under the next sequence number and wakes any long poll. */
  append(record: NewInboundRecord): InboundRecord;
  /** Records with a sequence number above `seq`, oldest first, at most `limit`. */
  after(seq: number, limit: number): InboundRecord[];
  /** Resolves when a record above `seq` exists, when the wait ends, or when the signal aborts. */
  waitAfter(seq: number, waitMs: number, signal: AbortSignal): Promise<void>;
}

export function createInboundBuffer(file: string): InboundBuffer {
  const records: InboundRecord[] = [];
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf-8").split("\n")) {
      if (line.trim() === "") continue;
      records.push(JSON.parse(line) as InboundRecord);
    }
  }
  const waiters = new Set<() => void>();
  const wake = (): void => {
    for (const waiter of [...waiters]) waiter();
  };

  return {
    append(record) {
      const numbered: InboundRecord = { seq: (records[records.length - 1]?.seq ?? 0) + 1, ...record };
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify(numbered)}\n`, { mode: 0o600 });
      records.push(numbered);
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
