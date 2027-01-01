import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { drainIngress, openIngressQueue, retryDelayMs } from "../ingress-queue.js";

const Database = createRequire(import.meta.url)("better-sqlite3") as typeof BetterSqlite3;

describe("ingress queue", () => {
  it("stores an enqueued reply as pending with its payload", () => {
    const queue = openIngressQueue(":memory:");
    const id = queue.enqueue("telegram", { paneId: "%3", text: "yes" }, 1_000);

    const due = queue.due(1_000);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ id, platform: "telegram", state: "pending", attempts: 0 });
    expect(due[0].payload).toEqual({ paneId: "%3", text: "yes" });
    queue.close();
  });

  it("marks a row dead after five failed deliveries and keeps the last error", () => {
    const queue = openIngressQueue(":memory:");
    const id = queue.enqueue("slack", { paneId: "%1", text: "go" }, 0);

    let now = 0;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const row = queue.markFailed(id, `inject failed ${attempt}`, now);
      expect(row.attempts).toBe(attempt);
      now = row.nextAt;
    }

    const dead = queue.listDead();
    expect(dead).toHaveLength(1);
    expect(dead[0]).toMatchObject({ id, state: "dead", attempts: 5, lastError: "inject failed 5" });
    expect(queue.due(Number.MAX_SAFE_INTEGER)).toEqual([]);
    queue.close();
  });

  it("waits the growing delay before a failed row is due again", () => {
    const queue = openIngressQueue(":memory:");
    const id = queue.enqueue("discord", { paneId: "%2", text: "ok" }, 0);

    const row = queue.markFailed(id, "pane empty", 10_000);
    expect(row.nextAt).toBe(10_000 + retryDelayMs(1));
    expect(queue.due(10_000)).toEqual([]);
    expect(queue.due(row.nextAt)).toHaveLength(1);
    expect(retryDelayMs(2)).toBeGreaterThan(retryDelayMs(1));
    queue.close();
  });

  it("marks a row dead at once when its reply may have reached the pane", async () => {
    const queue = openIngressQueue(":memory:");
    const id = queue.enqueue("slack", { paneId: "%1", text: "maybe" }, 0);
    const deliver = vi.fn(async () => "dead" as const);

    await expect(drainIngress(queue, deliver, () => 0)).resolves.toEqual({ delivered: 0, failed: 1 });
    await expect(drainIngress(queue, deliver, () => 1_000_000)).resolves.toEqual({ delivered: 0, failed: 0 });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(queue.listDead()).toMatchObject([{ id, state: "dead", lastError: "not injected, not retried" }]);
    queue.close();
  });

  it("resubmits a dead row once and delivers it with one injection", async () => {
    const queue = openIngressQueue(":memory:");
    const id = queue.enqueue("telegram", { paneId: "%3", text: "again" }, 0);
    for (let attempt = 1; attempt <= 5; attempt++) queue.markFailed(id, "boom", 0);

    expect(queue.resubmit(id, 500)).toBe(true);
    expect(queue.resubmit(id, 500)).toBe(false);

    const deliver = vi.fn(async () => "delivered" as const);
    const result = await drainIngress(queue, deliver, () => 500);

    expect(result).toEqual({ delivered: 1, failed: 0 });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(queue.countByState()).toEqual({ pending: 0, done: 1, dead: 0 });
    queue.close();
  });

  it("keeps a held row out of the due rows until releaseHeld makes it due again", async () => {
    const queue = openIngressQueue(":memory:");
    const id = queue.enqueue("slack", { paneId: "%1", text: "held" }, 0);

    const result = await drainIngress(queue, async () => "held" as const, () => 0);

    expect(result).toEqual({ delivered: 0, failed: 0 });
    expect(queue.due(0)).toEqual([]);
    expect(queue.countByState().pending).toBe(1);
    expect(queue.releaseHeld()).toBe(1);
    expect(queue.due(0).map((row) => row.id)).toEqual([id]);
  });

  it("settles a held row once its injection is done, so it is never due again", () => {
    const queue = openIngressQueue(":memory:");
    const id = queue.enqueue("slack", { paneId: "%1", text: "typed" }, 0);
    queue.hold(id);

    queue.markDone(id);

    expect(queue.countByState()).toEqual({ pending: 0, done: 1, dead: 0 });
    expect(queue.releaseHeld()).toBe(0);
  });

  it("retries a held row whose injection failed by the usual backoff", () => {
    const queue = openIngressQueue(":memory:");
    const id = queue.enqueue("slack", { paneId: "%1", text: "refused" }, 0);
    queue.hold(id);

    const row = queue.markFailed(id, "pane injection failed", 10_000);

    expect(row.attempts).toBe(1);
    expect(queue.due(10_999)).toEqual([]);
    expect(queue.due(11_000).map((due) => due.id)).toEqual([id]);
  });

  it("drain keeps a failed row pending and marks a successful one done", async () => {
    const queue = openIngressQueue(":memory:");
    queue.enqueue("telegram", { text: "a" }, 0);
    queue.enqueue("telegram", { text: "b" }, 0);

    const deliver = vi.fn(async (row: { payload: unknown }) =>
      (row.payload as { text: string }).text === "a" ? ("delivered" as const) : ("retry" as const),
    );
    const result = await drainIngress(queue, deliver, () => 0);

    expect(result).toEqual({ delivered: 1, failed: 1 });
    expect(queue.countByState()).toEqual({ pending: 1, done: 1, dead: 0 });
    queue.close();
  });
});

describe("ingress queue on disk", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-ingress-queue-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("blanks the payload of a delivered row, so the reply text is not kept", async () => {
    const file = join(dir, "ingress.sqlite");
    const queue = openIngressQueue(file);
    const id = queue.enqueue("telegram", { paneId: "%3", text: "secret reply" }, 0);
    await drainIngress(queue, async () => "delivered" as const, () => 0);
    queue.close();

    const raw = new Database(file);
    const row = raw
      .prepare<[number], { state: string; payload: string }>("SELECT state, payload FROM ingress WHERE id = ?")
      .get(id);
    raw.close();
    expect(row).toEqual({ state: "done", payload: "null" });
  });

  it("keeps the recipient of a row after the file is closed and opened again", () => {
    const file = join(dir, "ingress.sqlite");
    const queue = openIngressQueue(file);
    const id = queue.enqueue("telegram", { text: "kept" }, 0);
    queue.setRecipient(id, { kind: "task", name: "a", paneId: "%9", server: "1:1" });
    queue.close();

    const reopened = openIngressQueue(file);
    expect(reopened.due(0)).toMatchObject([{ id, recipient: { kind: "task", name: "a", paneId: "%9", server: "1:1" } }]);
    reopened.close();
  });

  it("opens a file of the first schema with its rows, which get a recipient like any other row", () => {
    const file = join(dir, "ingress.sqlite");
    const old = new Database(file);
    old.exec(`
      CREATE TABLE IF NOT EXISTS ingress (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        ts TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'done', 'dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS ingress_due ON ingress (state, next_at);
    `);
    old
      .prepare("INSERT INTO ingress (platform, ts, payload, state, attempts, next_at) VALUES ('telegram', ?, ?, 'pending', 0, 0)")
      .run(new Date(0).toISOString(), JSON.stringify({ paneId: "%3", text: "old row" }));
    old.close();

    const queue = openIngressQueue(file);
    const [row] = queue.due(0);
    expect(row).toMatchObject({ platform: "telegram", state: "pending", payload: { paneId: "%3", text: "old row" } });
    expect(row.recipient).toBeUndefined();

    queue.setRecipient(row.id, { kind: "pane", paneId: "%3" });
    expect(queue.due(0)[0].recipient).toEqual({ kind: "pane", paneId: "%3" });
    queue.close();
  });

  it("marks an unreadable row dead and keeps the drain going past it", async () => {
    const file = join(dir, "ingress.sqlite");
    const queue = openIngressQueue(file);
    queue.enqueue("telegram", { paneId: "%3", text: "ok" }, 0);
    const raw = new Database(file);
    raw
      .prepare("INSERT INTO ingress (platform, ts, payload, state, attempts, next_at) VALUES ('telegram', ?, '{not json', 'pending', 0, 0)")
      .run(new Date(0).toISOString());
    raw.close();

    await expect(drainIngress(queue, async () => "delivered" as const, () => 0)).resolves.toEqual({ delivered: 1, failed: 0 });
    expect(queue.listDead()).toMatchObject([{ platform: "telegram", state: "dead", lastError: "unreadable payload" }]);
    queue.close();
  });
});
