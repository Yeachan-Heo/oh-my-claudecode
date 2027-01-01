/**
 * The chats the channel stream writes text blocks to, as the reply daemon records them (streamBlockTargetsOf at start,
 * cleared at stop), and what activeStreamBlockTargets reports. The state and PID files are real, in a temporary state
 * directory; the platform calls that stop the daemon are fakes.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  activeStreamBlockTargets,
  stopReplyListener,
  streamBlockTargetsOf,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";

// The state paths are fixed when reply-listener.ts is loaded, so the state directory must be set before that.
const stateHome = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-stream-block-targets-")));
  process.env.OMC_HOME = dir;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  return dir;
});

const mocks = vi.hoisted(() => ({
  terminate: vi.fn(),
  liveness: vi.fn(),
}));

vi.mock("../../platform/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../platform/index.js")>();
  return { ...actual, terminateOwnedProcessTree: mocks.terminate, isProcessIdentityLive: mocks.liveness };
});

const STATE_DIR = join(stateHome, "state");
const STATE_FILE = join(STATE_DIR, "reply-listener-state.json");
const PID_FILE = join(STATE_DIR, "reply-listener.pid");

const TARGETS = ["telegram|123:42", "discord-bot|C1"];
const GENERATION = "generation-stream-targets";
const IDENTITY = "ticks:11";

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;

/** The state of a running listener with the given stream targets. */
function runningState(streamBlockTargets: string[] | undefined): ReplyListenerState {
  return {
    isRunning: true,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    lastPollAt: null,
    telegramLastUpdateId: null,
    discordLastMessageId: null,
    messagesInjected: 0,
    errors: 0,
    generation: GENERATION,
    processStartIdentity: IDENTITY,
    streamBlockTargets,
  };
}

/** Writes the state and the PID record of a running listener, as the daemon does. */
function writeListener(state: ReplyListenerState): void {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state));
  writeFileSync(
    PID_FILE,
    JSON.stringify({ pid: state.pid, generation: state.generation, processStartIdentity: state.processStartIdentity }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.terminate.mockReset();
  mocks.terminate.mockResolvedValue("terminated");
  mocks.liveness.mockReset();
  mocks.liveness.mockResolvedValue("live");
  for (const file of [STATE_FILE, PID_FILE]) rmSync(file, { force: true });
});

afterAll(() => {
  rmSync(stateHome, { recursive: true, force: true });
  delete process.env.OMC_HOME;
});

describe("activeStreamBlockTargets", () => {
  it("is empty when no daemon runs, even if the state still holds targets", () => {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(runningState(TARGETS)));

    expect(activeStreamBlockTargets()).toEqual([]);
  });

  it("lists the targets of a running daemon", () => {
    writeListener(runningState(TARGETS));

    expect(activeStreamBlockTargets()).toEqual(TARGETS);
  });

  it("is empty for a running daemon that recorded no targets", () => {
    writeListener(runningState([]));

    expect(activeStreamBlockTargets()).toEqual([]);
  });

  it("is empty after the daemon is stopped, and the stopped state keeps no targets", async () => {
    writeListener(runningState(TARGETS));

    const result = await stopReplyListener();

    expect(result.success).toBe(true);
    expect(activeStreamBlockTargets()).toEqual([]);
    expect(readJson(STATE_FILE).streamBlockTargets).toEqual([]);
    expect(existsSync(PID_FILE)).toBe(false);
  });
});

describe("streamBlockTargetsOf", () => {
  const chats = {
    telegramBotToken: "123:TOKEN",
    telegramChatId: "42",
    discordBotToken: "D",
    discordChannelId: "C1",
    slackBotToken: "xoxb-T",
    slackChannelId: "C2",
  } as unknown as ReplyListenerDaemonConfig;

  it("lists every configured chat with the blocks flag", () => {
    expect(streamBlockTargetsOf(chats, { OMC_CHANNEL_STREAM: "progress,blocks" })).toEqual([
      "telegram|123:42",
      "discord-bot|C1",
      "slack-bot|C2",
    ]);
  });

  it("is empty without the blocks flag", () => {
    expect(streamBlockTargetsOf(chats, { OMC_CHANNEL_STREAM: "progress" })).toEqual([]);
    expect(streamBlockTargetsOf(chats, {})).toEqual([]);
  });

  it("is empty when no chat is configured", () => {
    expect(streamBlockTargetsOf({} as ReplyListenerDaemonConfig, { OMC_CHANNEL_STREAM: "blocks" })).toEqual([]);
  });
});
