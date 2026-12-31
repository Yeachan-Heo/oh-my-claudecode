/**
 * A refusal by the rate limit waits for a free window and takes no attempt of the ingress queue, so a burst of messages
 * all arrives. The Interrupt hook writes the interrupt row of the channel stream, which the reply daemon reads as Stopped.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { InboundMessage } from "../inbound-router.js";
import { registerMessage } from "../session-registry.js";
import { registerPlatform, type InboundHandler } from "../platforms/registry.js";
import { ingressQueuePath } from "../channel-state.js";
import { openIngressQueue } from "../ingress-queue.js";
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
    providerRunningInPane: vi.fn(() => true),
    capturePaneContent: mocks.capturePaneContent,
    sendToPane: mocks.sendToPane,
    isTmuxAvailable: () => true,
  };
});

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: mocks.spawn };
});

import {
  drainIngressQueue,
  RateLimiter,
  startAdapterInbound,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";

// The durable fake adapter: its messages are written to the ingress queue, and its senders are the users in its list.
const FAKE_QUEUE_ID = "fakequeue";
const durableStarted: { handler?: InboundHandler } = {};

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

  beforeAll(() => {
    registerPlatform({
      id: FAKE_QUEUE_ID,
      durableInbound: true,
      send: () => Promise.reject(new Error("the durable fake adapter does not send")),
      startInbound: async (onMessage) => {
        durableStarted.handler = onMessage;
      },
    });
  });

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
