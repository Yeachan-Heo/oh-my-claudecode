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

  it("keeps its stdin open: a consumer that would end on stdin EOF keeps running until it is stopped", async () => {
    const fake = join(dir, "fake-lark-cli-stdin.mjs");
    writeFileSync(
      fake,
      'process.stdin.resume();\nprocess.stdin.on("end", () => process.exit(0));\nconsole.log(JSON.stringify({ n: 1 }));\n',
    );
    const events: unknown[] = [];
    const consumer = startLarkEventConsumer({
      command: process.execPath,
      args: [fake, "event", "consume", "im.message.receive_v1"],
      onEvent: (event) => events.push(event),
    });

    await vi.waitFor(() => expect(events).toEqual([{ n: 1 }]));
    const outcome = await Promise.race([
      consumer.closed.then(() => "closed"),
      new Promise((resolve) => setTimeout(() => resolve("running"), 300)),
    ]);
    expect(outcome).toBe("running");

    consumer.stop();
    await expect(consumer.closed).resolves.toBeNull();
  });

  it("hands each stderr line to onStderr and keeps the exit code", async () => {
    const fake = join(dir, "fake-lark-cli-err.mjs");
    writeFileSync(fake, 'console.error("auth failed for app cli_test");\nprocess.exit(3);\n');
    const stderr: string[] = [];
    const consumer = startLarkEventConsumer({
      command: process.execPath,
      args: [fake],
      onEvent: () => undefined,
      onStderr: (line) => stderr.push(line),
    });

    await expect(consumer.closed).resolves.toBe(3);
    expect(stderr).toEqual(["auth failed for app cli_test"]);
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
  // One line of `lark-cli event consume im.message.receive_v1` (lark-cli v1.0.101, ImMessageReceiveOutput)
  const line = {
    type: "im.message.receive_v1",
    event_id: "e-1",
    timestamp: "1700000000000",
    id: "om_1",
    message_id: "om_1",
    create_time: "1700000000000",
    chat_id: "oc_group",
    chat_type: "group",
    message_type: "text",
    sender_id: "ou_owner",
    sender_type: "user",
    content: "@Bot status",
    mentions: [{ key: "@_user_1", id: "ou_bot", name: "Bot" }],
  };

  it("maps a flat im.message.receive_v1 line to a message the reply path reads", () => {
    expect(feishuMessageFromEvent(line)).toEqual({
      message_id: "om_1",
      msg_type: "text",
      create_time: "1700000000000",
      chat_id: "oc_group",
      sender: { id: "ou_owner", sender_type: "user" },
      body: { content: JSON.stringify({ text: "status" }) },
      parent_id: undefined,
      mentions: [{ key: "@_user_1", id: "ou_bot", name: "Bot" }],
    });
  });

  it("removes the rendered mention name from the text, so a command after the mention is read as a command", () => {
    expect(feishuMessageFromEvent({ ...line, content: "@Bot /activation always" })?.body).toEqual({
      content: JSON.stringify({ text: "/activation always" }),
    });
    expect(feishuMessageFromEvent({ ...line, content: "@Bot approve" })?.body).toEqual({
      content: JSON.stringify({ text: "approve" }),
    });
  });

  it("takes the parent of a reply from reply_to", () => {
    expect(feishuMessageFromEvent({ ...line, reply_to: "om_parent" })?.parent_id).toBe("om_parent");
    expect(feishuMessageFromEvent({ ...line, reply_to: "" })?.parent_id).toBeUndefined();
  });

  it("does not read the nested V2 envelope, which lark-cli does not print", () => {
    expect(
      feishuMessageFromEvent({
        header: { event_type: "im.message.receive_v1" },
        event: { message: { message_id: "om_1", chat_id: "oc_group" }, sender: { sender_id: { open_id: "ou_owner" } } },
      }),
    ).toBeUndefined();
  });

  it("returns undefined for a line without its sender or message id", () => {
    expect(feishuMessageFromEvent({ ...line, sender_id: undefined })).toBeUndefined();
    expect(feishuMessageFromEvent({ ...line, message_id: undefined })).toBeUndefined();
  });

  it("ignores other event types", () => {
    expect(feishuMessageFromEvent({ type: "card.action.trigger" })).toBeUndefined();
  });
});
