import { describe, it, expect, vi } from "vitest";
import { drainIngress, openIngressQueue, retryDelayMs } from "../ingress-queue.js";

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

  it("resubmits a dead row once and delivers it with one injection", async () => {
    const queue = openIngressQueue(":memory:");
    const id = queue.enqueue("telegram", { paneId: "%3", text: "again" }, 0);
    for (let attempt = 1; attempt <= 5; attempt++) queue.markFailed(id, "boom", 0);

    expect(queue.resubmit(id, 500)).toBe(true);
    expect(queue.resubmit(id, 500)).toBe(false);

    const deliver = vi.fn(async () => true);
    const result = await drainIngress(queue, deliver, () => 500);

    expect(result).toEqual({ delivered: 1, failed: 0 });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(queue.countByState()).toEqual({ pending: 0, done: 1, dead: 0 });
    queue.close();
  });

  it("drain keeps a failed row pending and marks a successful one done", async () => {
    const queue = openIngressQueue(":memory:");
    queue.enqueue("telegram", { text: "a" }, 0);
    queue.enqueue("telegram", { text: "b" }, 0);

    const deliver = vi.fn(async (row: { payload: unknown }) => (row.payload as { text: string }).text === "a");
    const result = await drainIngress(queue, deliver, () => 0);

    expect(result).toEqual({ delivered: 1, failed: 1 });
    expect(queue.countByState()).toEqual({ pending: 1, done: 1, dead: 0 });
    queue.close();
  });
});
