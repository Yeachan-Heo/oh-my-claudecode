/**
 * A refusal by the rate limit waits for a free window and takes no attempt of the ingress queue, so a burst of messages
 * all arrives. The Interrupt hook writes the interrupt row of the channel stream, which the reply daemon reads as Stopped.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseReplyRoutes, type InboundMessage } from "../inbound-router.js";
import { registerMessage } from "../session-registry.js";
import { registerPlatform, type InboundHandler } from "../platforms/registry.js";
import { ingressQueuePath } from "../channel-state.js";
import { openIngressQueue } from "../ingress-queue.js";
import {
  addChatTask,
  chatTasksPath,
  findChatTaskRecord,
  readChatTasks,
  selectChatTask,
  selectedChatTask,
  updateChatTasks,
} from "../chat-tasks.js";
import { phaseOfRow } from "../phase-reactions.js";
import { getGlobalOmcStateRoot } from "../../utils/paths.js";
import { recordChannelStreamRow } from "../../../scripts/lib/progress-draft.mjs";

// The state paths are fixed when reply-listener.ts is loaded, so the state directory must be set before that.
const stateHome = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "omc-ingress-rate-"));
  process.env.OMC_HOME = dir;
  return dir;
});

const mocks = vi.hoisted(() => ({
  capturePaneContent: vi.fn(),
  sendToPane: vi.fn(),
  tmuxExec: vi.fn(),
  spawn: vi.fn(),
  tmuxPanes: [] as Array<{ id: string; server: string }>,
}));

vi.mock("../../cli/tmux-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../cli/tmux-utils.js")>();
  return { ...actual, tmuxExec: mocks.tmuxExec };
});

vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>();
  return {
    ...actual,
    providerRunningInPaneAsync: vi.fn(async (_paneId: string, _socket?: string): Promise<boolean | null> => true),
    capturePaneContent: mocks.capturePaneContent,
    sendToPane: mocks.sendToPane,
    // Routed replies send through the outcome primitive, which reports through sendToPane: the sends stay counted there.
    sendToPaneOutcome: vi.fn((paneId: string, text: string, pressEnter = true) =>
      mocks.sendToPane(paneId, text, pressEnter) ? "delivered" : "not_attempted",
    ),
    isTmuxAvailable: () => true,
    listTmuxPanesStrict: () => mocks.tmuxPanes,
  };
});

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: mocks.spawn };
});

import {
  deliverRoutedMessages,
  drainIngressQueue,
  RateLimiter,
  startAdapterInbound,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";

// The durable fake adapter: its messages are written to the ingress queue, and its senders are the users in its list.
const FAKE_QUEUE_ID = "fakequeue";
const durableStarted: { handler?: InboundHandler } = {};

function registerDurableFakeAdapter(): void {
  registerPlatform({
    id: FAKE_QUEUE_ID,
    durableInbound: true,
    send: () => Promise.reject(new Error("the durable fake adapter does not send")),
    startInbound: async (onMessage) => {
      durableStarted.handler = onMessage;
    },
  });
}

const durableMessage = (overrides: Partial<InboundMessage>): InboundMessage => ({
  platform: "spoofed",
  chat: "room-1",
  senderId: "42",
  sender: "alice",
  messageId: "m-1",
  text: "hello",
  ...overrides,
});

/** The row counts of the ingress queue the daemon writes, read through a second connection to the same file. */
function queueCounts() {
  const queue = openIngressQueue(ingressQueuePath());
  try {
    return queue.countByState();
  } finally {
    queue.close();
  }
}

describe("a burst over the rate limit reaches the pane in full", () => {
  const config = { includePrefix: false, maxMessageLength: 500 } as unknown as ReplyListenerDaemonConfig;
  const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;

  beforeAll(registerDurableFakeAdapter);

  beforeEach(() => {
    process.env.OMC_FAKEQUEUE = "1";
    process.env.OMC_FAKEQUEUE_ALLOWED_USERS = "42";
    mocks.capturePaneContent.mockReturnValue("Claude Code session output");
    mocks.sendToPane.mockReset();
    mocks.sendToPane.mockReturnValue(true);
  });

  afterEach(() => {
    delete process.env.OMC_FAKEQUEUE;
    delete process.env.OMC_FAKEQUEUE_ALLOWED_USERS;
    vi.useRealTimers();
  });

  it("25 messages in one minute are all injected: the refused ones wait for a free window and no attempt is spent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2026-12-31T12:00:00Z");
    vi.setSystemTime(t0);
    registerMessage({
      platform: FAKE_QUEUE_ID,
      messageId: "bot-root-burst",
      sessionId: "s-burst",
      tmuxPaneId: "%64",
      tmuxSessionName: "",
      event: "session-idle",
      createdAt: new Date(t0).toISOString(),
    });
    startAdapterInbound(config, state, new RateLimiter(100), new AbortController().signal, () => {});
    const deliver = durableStarted.handler;
    if (deliver === undefined) throw new Error("the durable fake adapter did not start its inbound loop");
    for (let i = 0; i < 25; i++) {
      await deliver(durableMessage({ messageId: `burst-${i}`, replyTo: "bot-root-burst", text: `message ${i}` }));
    }

    // A poll cycle every 3 s for two minutes. The limit is 10 a minute, so the window frees at the first minute mark.
    const limiter = new RateLimiter(10);
    for (let elapsed = 0; elapsed <= 120_000; elapsed += 3_000) {
      vi.setSystemTime(t0 + elapsed);
      await drainIngressQueue(config, state, limiter);
    }

    expect(queueCounts()).toMatchObject({ pending: 0, done: 25, dead: 0 });
    expect(mocks.sendToPane).toHaveBeenCalledTimes(25);
  });
});

describe("a series of long messages on a chat route reaches the pane in full", () => {
  const ROUTE_LIMIT = 300;
  const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;

  beforeAll(registerDurableFakeAdapter);

  beforeEach(() => {
    process.env.OMC_FAKEQUEUE = "1";
    process.env.OMC_FAKEQUEUE_ALLOWED_USERS = "42";
    process.env.OMC_REPLY_ROUTES = "1";
    mocks.capturePaneContent.mockReturnValue("Claude Code session output");
    mocks.sendToPane.mockReset();
    mocks.sendToPane.mockReturnValue(true);
  });

  afterEach(() => {
    delete process.env.OMC_FAKEQUEUE;
    delete process.env.OMC_FAKEQUEUE_ALLOWED_USERS;
    delete process.env.OMC_REPLY_ROUTES;
    vi.useRealTimers();
  });

  it("splits the long texts of one debounce window into injections at message boundaries, each row done only once its own text is typed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2026-12-31T13:00:00Z");
    vi.setSystemTime(t0);
    const config = {
      includePrefix: false,
      maxMessageLength: 500,
      routes: parseReplyRoutes([
        {
          platform: FAKE_QUEUE_ID,
          chat: "room-1",
          target: { pane: "%65" },
          allowFrom: ["42"],
          activation: "always",
          maxInjectChars: ROUTE_LIMIT,
        },
      ]),
    } as unknown as ReplyListenerDaemonConfig;
    const texts = Array.from({ length: 8 }, (_, index) => `part ${index}: ${"x".repeat(120)}`);
    const before = queueCounts().done;
    // Each pane injection records how many rows were done when it was typed.
    const typedAt: { text: string; done: number }[] = [];
    mocks.sendToPane.mockImplementation((_pane: string, text: string) => {
      typedAt.push({ text, done: queueCounts().done - before });
      return true;
    });

    startAdapterInbound(config, state, new RateLimiter(100), new AbortController().signal, () => {});
    const deliver = durableStarted.handler;
    if (deliver === undefined) throw new Error("the durable fake adapter did not start its inbound loop");
    for (const [index, text] of texts.entries()) {
      await deliver(durableMessage({ platform: FAKE_QUEUE_ID, messageId: `route-${index}`, text }));
    }

    // The rows enter the chat batcher and wait for the debounce: nothing is typed and nothing is done yet.
    const limiter = new RateLimiter(100);
    await drainIngressQueue(config, state, limiter);
    expect(mocks.sendToPane).not.toHaveBeenCalled();
    expect(queueCounts().done).toBe(before);

    vi.setSystemTime(t0 + 2_000);
    await deliverRoutedMessages(config, state, limiter);

    const typed = typedAt.map((entry) => entry.text);
    expect(typed.length).toBeGreaterThan(1);
    for (const text of typed) expect(text.length).toBeLessThanOrEqual(ROUTE_LIMIT);
    // No content is lost: each message is typed exactly once, in the injection that carries its row.
    for (const text of texts) expect(typed.filter((item) => item.includes(text))).toHaveLength(1);
    // A row is done only after its own text is typed: at each injection, exactly the messages typed before it are done.
    let typedBefore = 0;
    for (const entry of typedAt) {
      expect(entry.done).toBe(typedBefore);
      typedBefore += texts.filter((item) => entry.text.includes(item)).length;
    }
    expect(typedBefore).toBe(texts.length);
    expect(queueCounts()).toMatchObject({ pending: 0 });
    expect(queueCounts().done).toBe(before + texts.length);
  });
});

describe("a message held by the rate limit keeps its place ahead of a session command of the same sender", () => {
  const key = { channel: FAKE_QUEUE_ID, chatId: "room-1", senderId: "42" };
  const TASK_SERVER = "test-server:1";
  const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;

  /** The queue rows that still wait, in id order. A row waiting for a free window is due at its own time. */
  function waitingRows() {
    const queue = openIngressQueue(ingressQueuePath());
    try {
      return queue.due(Number.MAX_SAFE_INTEGER, 100);
    } finally {
      queue.close();
    }
  }

  const messageIdOf = (row: { payload: unknown }): string =>
    (row.payload as { message: InboundMessage }).message.messageId;

  function selectedTaskName(): string | undefined {
    return selectedChatTask(findChatTaskRecord(readChatTasks(), key))?.name;
  }

  beforeAll(registerDurableFakeAdapter);

  beforeEach(() => {
    process.env.OMC_FAKEQUEUE = "1";
    process.env.OMC_FAKEQUEUE_ALLOWED_USERS = "42";
    process.env.OMC_REPLY_ROUTES = "1";
    process.env.OMC_CHAT_SESSIONS = "1";
    mocks.capturePaneContent.mockReturnValue("Claude Code session output");
    mocks.sendToPane.mockReset();
    mocks.sendToPane.mockReturnValue(true);
    mocks.tmuxPanes.push({ id: "%71", server: TASK_SERVER }, { id: "%72", server: TASK_SERVER });
    updateChatTasks(key, (record) => {
      addChatTask(record, { name: "a", paneId: "%71", server: TASK_SERVER, state: "active" });
      addChatTask(record, { name: "b", paneId: "%72", server: TASK_SERVER, state: "active" });
      selectChatTask(record, "a");
    });
  });

  afterEach(() => {
    delete process.env.OMC_FAKEQUEUE;
    delete process.env.OMC_FAKEQUEUE_ALLOWED_USERS;
    delete process.env.OMC_REPLY_ROUTES;
    delete process.env.OMC_CHAT_SESSIONS;
    mocks.tmuxPanes.length = 0;
    rmSync(chatTasksPath(), { force: true });
    vi.useRealTimers();
  });

  it("the older text waits for the rate limit with its row and reaches the task selected when it was sent; the command after it selects the next task only once that text is typed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2026-12-31T14:00:00Z");
    vi.setSystemTime(t0);
    const config = {
      includePrefix: false,
      maxMessageLength: 500,
      routes: parseReplyRoutes([
        {
          platform: FAKE_QUEUE_ID,
          chat: "room-1",
          target: { pane: "%65" },
          allowFrom: ["42"],
          activation: "always",
          maxInjectChars: 300,
        },
      ]),
    } as unknown as ReplyListenerDaemonConfig;
    // Two sends in the last minute: the limit of two a minute is full until t0 + 60 s.
    const limiter = new RateLimiter(2);
    expect(limiter.canProceed()).toBe(true);
    expect(limiter.canProceed()).toBe(true);
    const before = queueCounts().done;
    // Each pane injection records the task that was selected when its text was typed.
    const typed: { pane: string; text: string; task: string | undefined }[] = [];
    mocks.sendToPane.mockImplementation((pane: string, text: string) => {
      typed.push({ pane, text, task: selectedTaskName() });
      return true;
    });

    startAdapterInbound(config, state, limiter, new AbortController().signal, () => {});
    const deliver = durableStarted.handler;
    if (deliver === undefined) throw new Error("the durable fake adapter did not start its inbound loop");
    await deliver(durableMessage({ platform: FAKE_QUEUE_ID, messageId: "order-old", text: "run the build for a" }));
    await deliver(durableMessage({ platform: FAKE_QUEUE_ID, messageId: "order-new", text: "/session use b" }));

    // One poll cycle, as the daemon runs it: the batches are injected, then the queue is drained into the batcher.
    const pollCycle = async (): Promise<void> => {
      await deliverRoutedMessages(config, state, limiter);
      await drainIngressQueue(config, state, limiter);
    };

    await pollCycle();
    vi.setSystemTime(t0 + 3_000);
    await pollCycle();

    // The text is refused by the limit and the command behind it waits as well: both rows are due at the same time, in id order.
    expect(mocks.sendToPane).not.toHaveBeenCalled();
    const waiting = waitingRows();
    expect(waiting.map((row) => messageIdOf(row))).toEqual(["order-old", "order-new"]);
    expect(waiting.map((row) => row.nextAt)).toEqual([t0 + 60_000, t0 + 60_000]);
    expect(selectedTaskName()).toBe("a");

    // From the deadline on, the rows are delivered in id order: the text reaches task a, and only then the command selects b.
    for (let elapsed = 60_000; elapsed <= 120_000; elapsed += 3_000) {
      vi.setSystemTime(t0 + elapsed);
      await pollCycle();
    }

    expect(typed).toEqual([{ pane: "%71", text: expect.stringContaining("run the build for a"), task: "a" }]);
    expect(selectedTaskName()).toBe("b");
    expect(queueCounts()).toMatchObject({ pending: 0 });
    expect(queueCounts().done).toBe(before + 2);
  });
});

describe("the Interrupt hook event writes an interrupt row to the channel stream", () => {
  const sessionId = "sess-interrupt";
  const env = { OMC_CHANNEL_STREAM: "progress", TMUX_PANE: "%7" };
  let project: string;

  beforeEach(() => {
    project = join(stateHome, "project");
    mkdirSync(project, { recursive: true });
  });

  it("a user interrupt records a row the reply daemon reads as Stopped", () => {
    const data = { hook_event_name: "Interrupt", session_id: sessionId, cwd: project, source: "user" };
    expect(recordChannelStreamRow("Interrupt", data, project, env)).toBe(true);

    const pointer = JSON.parse(readFileSync(join(getGlobalOmcStateRoot(), "channel-stream", `${sessionId}.json`), "utf8"));
    const rows = readFileSync(pointer.progressPath, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    const last = rows[rows.length - 1];
    expect(last).toMatchObject({ kind: "interrupt" });
    expect(phaseOfRow(last)).toBe("stopped");
  });
});
