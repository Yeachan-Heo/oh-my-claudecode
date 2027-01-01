/**
 * Durable queue of inbound replies waiting for injection into a session pane.
 *
 * A reply is enqueued before its platform offset is saved; when the enqueue throws, the offset stays and the
 * reply is fetched again. A delivered row keeps no text. Only the injection is retried: a failed row waits a
 * growing delay and goes `dead` after INGRESS_MAX_ATTEMPTS failures. A refusal by the rate limit is no failure: the row
 * waits for a free window and takes no attempt. `resubmit` puts a dead row back in line.
 * A row whose message waits in memory for its injection is held: no drain selects it again until `releaseHeld`
 * runs at the next start, which makes every held row due again. A row also keeps the recipient its first attempt chose,
 * so a retry after a restart reaches the same recipient.
 */

import { chmodSync, mkdirSync } from "fs";
import { createRequire } from "module";
import { dirname } from "path";
import type BetterSqlite3 from "better-sqlite3";
import { redactTokens } from "./redact.js";

const requireFromHere = createRequire(import.meta.url);

export const INGRESS_MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 1_000;
const RETRY_CAP_MS = 60_000;
const DUE_BATCH_SIZE = 50;
/** `next_at` of a held row: far in the future, so `due` never selects it while the process that holds it runs. */
const HELD_NEXT_AT = Number.MAX_SAFE_INTEGER;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ingress (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  ts TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'done', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_at INTEGER NOT NULL DEFAULT 0,
  recipient TEXT
);
CREATE INDEX IF NOT EXISTS ingress_due ON ingress (state, next_at);
`;

/** Columns added after the first schema: a queue file created before them gets each one, and keeps its rows. */
const ADDED_COLUMNS: ReadonlyArray<{ name: string; definition: string }> = [{ name: "recipient", definition: "TEXT" }];

export type IngressState = "pending" | "done" | "dead";

export interface IngressRow {
  id: number;
  platform: string;
  ts: string;
  payload: unknown;
  state: IngressState;
  attempts: number;
  lastError: string | null;
  /** Epoch milliseconds before which a pending row is not retried. */
  nextAt: number;
  /** The recipient the row was first attempted for, as stored by setRecipient; undefined when none was stored. */
  recipient: unknown;
}

export interface IngressQueue {
  enqueue(platform: string, payload: unknown, now?: number): number;
  due(now: number, limit?: number): IngressRow[];
  markDone(id: number): void;
  markFailed(id: number, error: string, now: number): IngressRow;
  markDead(id: number, error: string): void;
  defer(id: number, nextAt: number): void;
  setRecipient(id: number, recipient: unknown): void;
  hold(id: number): void;
  releaseHeld(): number;
  resubmit(id: number, now: number): boolean;
  listDead(): IngressRow[];
  countByState(): Record<IngressState, number>;
  close(): void;
}

/**
 * `delivered`: the reply reached the pane. `retry`: nothing reached it, a later attempt may deliver. `dead`: it may have
 * reached the pane, so it is never retried. `held`: the message waits in memory for its injection, which settles the row.
 * `{ deferUntil }`: the rate limit refused it; the row is due again at that epoch time and no attempt is counted.
 */
export type DeliveryOutcome = "delivered" | "retry" | "dead" | "held" | { deferUntil: number };

export interface DrainResult {
  delivered: number;
  failed: number;
}

interface IngressRecord {
  id: number;
  platform: string;
  ts: string;
  payload: string;
  state: IngressState;
  attempts: number;
  last_error: string | null;
  next_at: number;
  recipient: string | null;
}

/** Delay before the next attempt once `attempts` deliveries have failed: 1 s, 2 s, 4 s, 8 s, capped at 60 s. */
export function retryDelayMs(attempts: number): number {
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
}

/** The stored payload, or undefined when its text is not JSON (a damaged row). */
function parsePayload(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function toRow(record: IngressRecord): IngressRow {
  return {
    id: record.id,
    platform: record.platform,
    ts: record.ts,
    payload: parsePayload(record.payload),
    state: record.state,
    attempts: record.attempts,
    lastError: record.last_error,
    nextAt: record.next_at,
    recipient: record.recipient === null ? undefined : parsePayload(record.recipient),
  };
}

/** Opens (creating if needed) the queue at `file`. Pass ":memory:" for a throwaway queue. */
export function openIngressQueue(file: string): IngressQueue {
  const persistent = file !== ":memory:";
  if (persistent) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });

  // Loaded lazily: the switch-off path never touches the native module.
  const Database = requireFromHere("better-sqlite3") as typeof BetterSqlite3;
  const db = new Database(file);
  if (persistent) chmodSync(file, 0o600);
  db.pragma("busy_timeout = 5000");
  if (persistent) db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  // Checked under the write lock: a second process that opens the file at the same time finds the columns already added.
  const addMissingColumns = db.transaction(() => {
    const columns = db.pragma("table_info(ingress)") as Array<{ name: string }>;
    for (const column of ADDED_COLUMNS) {
      if (!columns.some((existing) => existing.name === column.name)) {
        db.exec(`ALTER TABLE ingress ADD COLUMN ${column.name} ${column.definition}`);
      }
    }
  });
  addMissingColumns.immediate();

  const insert = db.prepare(
    "INSERT INTO ingress (platform, ts, payload, state, attempts, next_at) VALUES (?, ?, ?, 'pending', 0, ?)",
  );
  const selectDue = db.prepare<[number, number], IngressRecord>(
    "SELECT * FROM ingress WHERE state = 'pending' AND next_at <= ? ORDER BY id LIMIT ?",
  );
  const selectById = db.prepare<[number], IngressRecord>("SELECT * FROM ingress WHERE id = ?");
  // A delivered reply keeps no text: the payload is blanked with the state change
  const markDone = db.prepare("UPDATE ingress SET state = 'done', payload = 'null' WHERE id = ?");
  const markUnreadable = db.prepare(
    "UPDATE ingress SET state = 'dead', last_error = 'unreadable payload' WHERE id = ?",
  );
  const updateFailure = db.prepare(
    "UPDATE ingress SET attempts = ?, last_error = ?, state = ?, next_at = ? WHERE id = ?",
  );
  const markDeadStmt = db.prepare("UPDATE ingress SET state = 'dead', attempts = attempts + 1, last_error = ? WHERE id = ?");
  const setNextAt = db.prepare("UPDATE ingress SET next_at = ? WHERE id = ? AND state = 'pending'");
  const setRecipientStmt = db.prepare("UPDATE ingress SET recipient = ? WHERE id = ?");
  const releaseHeldStmt = db.prepare("UPDATE ingress SET next_at = 0 WHERE state = 'pending' AND next_at = ?");
  const resubmit = db.prepare(
    "UPDATE ingress SET state = 'pending', attempts = 0, last_error = NULL, next_at = ? WHERE id = ? AND state = 'dead'",
  );
  const selectDead = db.prepare<[], IngressRecord>("SELECT * FROM ingress WHERE state = 'dead' ORDER BY id");
  const counts = db.prepare<[], { state: IngressState; n: number }>(
    "SELECT state, COUNT(*) AS n FROM ingress GROUP BY state",
  );

  const recordFailure = db.transaction((id: number, error: string, now: number): IngressRow => {
    const current = selectById.get(id);
    if (!current) throw new Error(`ingress row ${id} does not exist`);
    const attempts = current.attempts + 1;
    const state: IngressState = attempts >= INGRESS_MAX_ATTEMPTS ? "dead" : "pending";
    const nextAt = now + retryDelayMs(attempts);
    updateFailure.run(attempts, error, state, nextAt, id);
    return toRow({ ...current, attempts, last_error: error, state, next_at: nextAt });
  });

  return {
    enqueue(platform, payload, now = Date.now()) {
      const result = insert.run(platform, new Date(now).toISOString(), JSON.stringify(payload), now);
      return Number(result.lastInsertRowid);
    },
    due(now, limit = DUE_BATCH_SIZE) {
      const rows: IngressRow[] = [];
      for (const record of selectDue.all(now, limit)) {
        if (parsePayload(record.payload) === undefined) markUnreadable.run(record.id);
        else rows.push(toRow(record));
      }
      return rows;
    },
    markDone(id) {
      markDone.run(id);
    },
    markFailed(id, error, now) {
      return recordFailure(id, error, now);
    },
    markDead(id, error) {
      markDeadStmt.run(error, id);
    },
    defer(id, nextAt) {
      setNextAt.run(nextAt, id);
    },
    setRecipient(id, recipient) {
      setRecipientStmt.run(JSON.stringify(recipient), id);
    },
    hold(id) {
      setNextAt.run(HELD_NEXT_AT, id);
    },
    releaseHeld() {
      return releaseHeldStmt.run(HELD_NEXT_AT).changes;
    },
    resubmit(id, now) {
      return resubmit.run(now, id).changes > 0;
    },
    listDead() {
      return selectDead.all().map(toRow);
    },
    countByState() {
      const result: Record<IngressState, number> = { pending: 0, done: 0, dead: 0 };
      for (const row of counts.all()) result[row.state] = row.n;
      return result;
    },
    close() {
      db.close();
    },
  };
}

/**
 * Delivers every due row once. `deliver` returns the outcome for the row; `retry`, and a throw, count as a failed
 * attempt, and `dead` moves the row to dead without another attempt.
 */
export async function drainIngress(
  queue: IngressQueue,
  deliver: (row: IngressRow) => Promise<DeliveryOutcome>,
  now: () => number = Date.now,
): Promise<DrainResult> {
  const result: DrainResult = { delivered: 0, failed: 0 };
  for (const row of queue.due(now())) {
    let outcome: DeliveryOutcome = "retry";
    let error = "delivery returned false";
    try {
      outcome = await deliver(row);
    } catch (caught) {
      error = redactTokens(caught instanceof Error ? caught.message : String(caught));
    }
    if (outcome === "delivered") {
      queue.markDone(row.id);
      result.delivered++;
    } else if (outcome === "held") {
      queue.hold(row.id);
    } else if (typeof outcome === "object") {
      queue.defer(row.id, outcome.deferUntil);
      result.failed++;
    } else if (outcome === "dead") {
      queue.markDead(row.id, "not injected, not retried");
      result.failed++;
    } else {
      queue.markFailed(row.id, error, now());
      result.failed++;
    }
  }
  return result;
}
