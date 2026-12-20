import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BoundedWorkQueue, feishuMessageFromEvent, startLarkEventConsumer } from "../lark-consume.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("BoundedWorkQueue", () => {
  it("runs at most 4 handlers at once and counts the events beyond 64 waiting", async () => {
    const gate = deferred();
    const queue = new BoundedWorkQueue<number>({
      concurrency: 4,
      capacity: 64,
      run: () => gate.promise,
    });

    let accepted = 0;
    for (let i = 0; i < 70; i++) {
      if (queue.push(i)) accepted++;
    }

    expect(accepted).toBe(68);
    expect(queue.dropped).toBe(2);
    expect(queue.maxActive).toBe(4);

    gate.resolve();
    await queue.idle();
  });
});

describe("startLarkEventConsumer", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-lark-consume-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("feeds 70 events from a fake lark-cli through the bounded queue", async () => {
    const fake = join(dir, "fake-lark-cli.mjs");
    writeFileSync(
      fake,
      "for (let i = 0; i < 70; i++) console.log(JSON.stringify({ n: i }));\n",
    );

    const gate = deferred();
    const queue = new BoundedWorkQueue<number>({ concurrency: 4, capacity: 64, run: () => gate.promise });
    const consumer = startLarkEventConsumer({
      command: process.execPath,
      args: [fake, "event", "consume", "im.message.receive_v1"],
      onEvent: (event) => {
        queue.push((event as { n: number }).n);
      },
    });

    await consumer.closed;
    expect(queue.dropped).toBe(2);
    expect(queue.maxActive).toBe(4);

    gate.resolve();
    await queue.idle();
  });

  it("reports a line that is not JSON and keeps the events around it", async () => {
    const fake = join(dir, "fake-lark-cli-log.mjs");
    writeFileSync(fake, 'console.log(JSON.stringify({ n: 1 }));\nconsole.log("warning: token refreshed");\nconsole.log(JSON.stringify({ n: 2 }));\n');
    const events: unknown[] = [];
    const errors: unknown[] = [];
    const consumer = startLarkEventConsumer({
      command: process.execPath,
      args: [fake],
      onEvent: (event) => events.push(event),
      onError: (error) => errors.push(error),
    });

    await consumer.closed;
    expect(events).toEqual([{ n: 1 }, { n: 2 }]);
    expect(errors).toHaveLength(1);
  });

  it("reports a missing lark-cli through onError instead of throwing", async () => {
    const errors: unknown[] = [];
    const consumer = startLarkEventConsumer({
      command: join(dir, "no-such-lark-cli"),
      args: [],
      onEvent: () => undefined,
      onError: (error) => errors.push(error),
    });

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    consumer.stop();
  });

  it("keeps reading after an event handler throws, and reports the error", async () => {
    const fake = join(dir, "fake-lark-cli-throw.mjs");
    writeFileSync(fake, 'console.log(JSON.stringify({ n: 1 }));\nconsole.log(JSON.stringify({ n: 2 }));\n');
    const seen: number[] = [];
    const errors: unknown[] = [];
    const consumer = startLarkEventConsumer({
      command: process.execPath,
      args: [fake],
      onEvent: (event) => {
        const n = (event as { n: number }).n;
        seen.push(n);
        if (n === 1) throw new Error("handler failed");
      },
      onError: (error) => errors.push(error),
    });

    await consumer.closed;
    expect(seen).toEqual([1, 2]);
    expect(errors).toHaveLength(1);
  });
});

describe("feishuMessageFromEvent", () => {
  const event = {
    header: { event_type: "im.message.receive_v1", event_id: "e-1", app_id: "cli_assistant" },
    event: {
      sender: { sender_id: { open_id: "ou_owner" }, sender_type: "user" },
      message: {
        message_id: "om_1",
        chat_id: "oc_group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 status" }),
        create_time: "1700000000000",
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }],
      },
    },
  };

  it("maps an im.message.receive_v1 event to a message", () => {
    expect(feishuMessageFromEvent(event)).toEqual({
      message_id: "om_1",
      msg_type: "text",
      create_time: "1700000000000",
      chat_id: "oc_group",
      sender: { id: "ou_owner", sender_type: "user" },
      body: { content: JSON.stringify({ text: "@_user_1 status" }) },
      parent_id: undefined,
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }],
    });
  });

  it("returns undefined for a message event without its message", () => {
    expect(feishuMessageFromEvent({ header: { event_type: "im.message.receive_v1" } })).toBeUndefined();
  });

  it("ignores other event types", () => {
    expect(feishuMessageFromEvent({ header: { event_type: "card.action.trigger" } })).toBeUndefined();
  });
});
