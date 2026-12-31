/**
 * The one-time replacement of a reply listener from before the version was recorded (replaceUnversionedListener), and
 * the start of a listener with the default cursors. The child processes and the platform identity calls are fakes; the
 * state and PID files are real, in a temporary state directory.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { RUNNING_VERSION } from "../../lib/daemon-code.js";
import {
  replaceUnversionedListener,
  startReplyListener,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";

// The state paths are fixed when reply-listener.ts is loaded, so the state directory must be set before that.
const stateHome = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "omc-reply-replace-"));
  process.env.OMC_HOME = dir;
  return dir;
});

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  terminate: vi.fn(),
  liveness: vi.fn(),
}));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: mocks.spawn };
});

vi.mock("../../platform/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../platform/index.js")>();
  return { ...actual, terminateOwnedProcessTree: mocks.terminate, isProcessIdentityLive: mocks.liveness };
});

vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>();
  return { ...actual, isTmuxAvailable: () => true };
});

const STATE_DIR = join(stateHome, "state");
const STATE_FILE = join(STATE_DIR, "reply-listener-state.json");
const PID_FILE = join(STATE_DIR, "reply-listener.pid");
const START_LOCK = join(STATE_DIR, "reply-listener-start.lock");

const OLD_PID = 4242;
const OLD_GENERATION = "generation-before-version";
const OLD_IDENTITY = "ticks:7";
const NEW_PID = 999999;

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;

/** A child process as spawn returns it: a pid and an unref method. */
const fakeChild = (pid: number | undefined) => Object.assign(new EventEmitter(), { pid, unref: () => {} });

/** The state of a listener from before the version was recorded, with cursors 41 and 'd9'. */
function oldListenerState(overrides: Partial<ReplyListenerState> = {}): ReplyListenerState {
  return {
    isRunning: true,
    pid: OLD_PID,
    startedAt: new Date().toISOString(),
    lastPollAt: null,
    telegramLastUpdateId: 41,
    discordLastMessageId: "d9",
    messagesInjected: 0,
    errors: 0,
    generation: OLD_GENERATION,
    processStartIdentity: OLD_IDENTITY,
    ...overrides,
  };
}

/** Writes the state and the PID record of a running listener. A field set to undefined is left out of both files. */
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
  mocks.spawn.mockReset();
  mocks.spawn.mockReturnValue(fakeChild(NEW_PID));
  mocks.terminate.mockReset();
  mocks.terminate.mockResolvedValue("terminated");
  mocks.liveness.mockReset();
  mocks.liveness.mockResolvedValue("dead");
  delete process.env.OMC_DAEMON_HANDOFF;
  delete process.env.OMC_REPLY_CARRY_CURSORS;
  for (const file of [STATE_FILE, PID_FILE, START_LOCK]) rmSync(file, { force: true });
});

afterAll(() => {
  rmSync(stateHome, { recursive: true, force: true });
  delete process.env.OMC_HOME;
});

describe("replaceUnversionedListener", () => {
  it("two replacements at once start one listener, which carries cursor 41", async () => {
    writeListener(oldListenerState());

    const results = await Promise.all([replaceUnversionedListener(), replaceUnversionedListener()]);

    expect(results.filter((result) => result.message.startsWith("Reply listener replaced"))).toHaveLength(1);
    expect(mocks.terminate).toHaveBeenCalledOnce();
    expect(mocks.terminate).toHaveBeenCalledWith(
      expect.objectContaining({ pid: OLD_PID, expectedStartIdentity: OLD_IDENTITY }),
    );
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(readJson(STATE_FILE)).toMatchObject({
      isRunning: true,
      pid: NEW_PID,
      telegramLastUpdateId: 41,
      discordLastMessageId: "d9",
      version: RUNNING_VERSION,
    });
    expect(readJson(STATE_FILE).generation).not.toBe(OLD_GENERATION);
    expect(existsSync(START_LOCK)).toBe(false);
  });

  it.each<[string, Partial<ReplyListenerState>]>([
    ["a version", { version: "1.0.0" }],
    ["no generation", { generation: undefined }],
    ["no start identity", { processStartIdentity: undefined }],
  ])("gives no signal and starts nothing for a state with %s", async (_label, overrides) => {
    writeListener(oldListenerState(overrides));

    const response = await replaceUnversionedListener();

    expect(response).toEqual({ success: true, message: "Reply listener needs no replacement" });
    expect(mocks.terminate).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["unknown", "deadline-exceeded"])(
    "starts nothing when the old listener is not stopped (%s)",
    async (termination) => {
      mocks.terminate.mockResolvedValue(termination);
      writeListener(oldListenerState());

      const response = await replaceUnversionedListener();

      expect(response.success).toBe(false);
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(readJson(STATE_FILE)).toMatchObject({ pid: OLD_PID, telegramLastUpdateId: 41 });
    },
  );

  it("tries a successor that gives no PID once more, with the same state", async () => {
    mocks.spawn.mockReturnValueOnce(fakeChild(undefined)).mockReturnValueOnce(fakeChild(NEW_PID));
    writeListener(oldListenerState());

    const response = await replaceUnversionedListener();

    expect(response.message).toMatch(/^Reply listener replaced/);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(readJson(STATE_FILE)).toMatchObject({
      isRunning: true,
      pid: NEW_PID,
      telegramLastUpdateId: 41,
      discordLastMessageId: "d9",
      version: RUNNING_VERSION,
    });
  });

  it.each<[string, () => unknown]>([
    ["no PID", () => fakeChild(undefined)],
    ["a spawn that throws", () => { throw new Error("spawn failed"); }],
  ])("keeps the cursors for the next start when no successor starts (%s)", async (_label, attempt) => {
    mocks.spawn.mockImplementation(attempt);
    writeListener(oldListenerState());

    const response = await replaceUnversionedListener();

    expect(response.success).toBe(false);
    expect(mocks.terminate).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(readJson(STATE_FILE)).toMatchObject({
      isRunning: false,
      pid: null,
      replacementFailed: true,
      telegramLastUpdateId: 41,
      discordLastMessageId: "d9",
    });
    expect(existsSync(PID_FILE)).toBe(false);

    mocks.spawn.mockReset();
    mocks.spawn.mockReturnValue(fakeChild(NEW_PID));
    const started = startReplyListener({} as ReplyListenerDaemonConfig);

    expect(started.success).toBe(true);
    expect(readJson(STATE_FILE)).toMatchObject({
      isRunning: true,
      pid: NEW_PID,
      telegramLastUpdateId: 41,
      discordLastMessageId: "d9",
    });
    expect(readJson(STATE_FILE)).not.toHaveProperty("replacementFailed");
  });
});

describe("a start without a replacement", () => {
  it("starts from zero cursors unless OMC_REPLY_CARRY_CURSORS=1", () => {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(oldListenerState({ isRunning: false, pid: null })));

    const response = startReplyListener({} as ReplyListenerDaemonConfig);

    expect(response.success).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(readJson(STATE_FILE)).toMatchObject({ telegramLastUpdateId: null, discordLastMessageId: null });
  });
});
