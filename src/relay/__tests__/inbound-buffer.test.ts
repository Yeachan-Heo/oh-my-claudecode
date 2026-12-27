/**
 * Connector inbound buffer: records get increasing sequence numbers, survive a restart from the JSONL file, and a
 * long poll returns as soon as a record arrives.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInboundBuffer, KEPT_RECORDS, MAX_BUFFERED_RECORDS } from "../inbound-buffer.js";

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-buffer-"));
  file = join(dir, "inbound.jsonl");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const record = (text: string) => ({
  platform: "telegram",
  chat: "42",
  reply_to_message_id: "77",
  sender: "alice",
  sender_id: "7",
  text,
});

describe("inbound buffer", () => {
  it("keeps three records while no agent reads them, and returns them after a restart", () => {
    const first = createInboundBuffer(file);
    first.append(record("one"));
    first.append(record("two"));
    first.append(record("three"));

    const restarted = createInboundBuffer(file);
    const pending = restarted.after(0, 100);
    expect(pending.map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(pending.map((item) => item.text)).toEqual(["one", "two", "three"]);
    expect(restarted.after(3, 100)).toEqual([]);
  });

  it("continues the sequence after a restart", () => {
    createInboundBuffer(file).append(record("one"));
    const next = createInboundBuffer(file).append(record("two"));
    expect(next.seq).toBe(2);
  });

  it("skips a line cut short by a crash and keeps the records around it", () => {
    createInboundBuffer(file).append(record("one"));
    appendFileSync(file, '{"seq":2,"platform":"tel');
    const restarted = createInboundBuffer(file);
    expect(restarted.after(0, 10).map((item) => item.text)).toEqual(["one"]);
    restarted.append(record("two"));
    expect(createInboundBuffer(file).after(0, 10).map((item) => item.text)).toEqual(["one", "two"]);
  });

  it("keeps one buffer id across restarts and gives another file its own", () => {
    const id = createInboundBuffer(file).id;
    expect(createInboundBuffer(file).id).toBe(id);
    expect(createInboundBuffer(join(dir, "other.jsonl")).id).not.toBe(id);
  });

  it("resolves a long poll when a record is appended", async () => {
    const buffer = createInboundBuffer(file);
    const controller = new AbortController();
    const waiting = buffer.waitAfter(0, 5_000, controller.signal);
    buffer.append(record("late"));
    await waiting;
    expect(buffer.after(0, 10).map((item) => item.text)).toEqual(["late"]);
    controller.abort();
  });

  it("returns from a long poll after the wait without records", async () => {
    const buffer = createInboundBuffer(file);
    const started = Date.now();
    await buffer.waitAfter(0, 20, new AbortController().signal);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(buffer.after(0, 10)).toEqual([]);
  });
});

describe("inbound buffer retention", () => {
  it("drops the oldest records past the limit and keeps the buffer id and the numbering", () => {
    const home = mkdtempSync(join(tmpdir(), "relay-buffer-cap-"));
    try {
      const file = join(home, "inbound.jsonl");
      const record = { platform: "telegram", chat: "42", sender: "a", sender_id: "1", text: "x" };
      const lines = [{ buffer: "b1" }, ...Array.from({ length: MAX_BUFFERED_RECORDS }, (_, i) => ({ seq: i + 1, ...record }))];
      writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
      const added = createInboundBuffer(file).append(record);
      expect(added.seq).toBe(MAX_BUFFERED_RECORDS + 1);
      const reopened = createInboundBuffer(file);
      const kept = reopened.after(0, MAX_BUFFERED_RECORDS);
      expect(reopened.id).toBe("b1");
      expect(kept).toHaveLength(KEPT_RECORDS);
      expect(kept[kept.length - 1].seq).toBe(added.seq);
      expect(reopened.append(record).seq).toBe(added.seq + 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
