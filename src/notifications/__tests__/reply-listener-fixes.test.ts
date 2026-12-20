/**
 * Regression tests for review findings on the reply listener: the Slack gate of processSlackSocketMessage, the daemon's
 * own start identity, the cursors reset across a restart unless switched on, the `--` before literal text in send-keys, and the
 * CLAUDE_CONFIG_DIR forwarded to the daemon.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The state paths are fixed when reply-listener.ts is loaded, so the state directory must be set before that.
const stateHome = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "omc-reply-fixes-"));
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
    capturePaneContent: mocks.capturePaneContent,
    sendToPane: mocks.sendToPane,
    isTmuxAvailable: () => true,
  };
});

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: mocks.spawn };
});

import { getProcessStartIdentity } from "../../platform/index.js";
import {
  buildReplyInjectionSteps,
  createMinimalDaemonEnv,
  processSlackSocketMessage,
  RateLimiter,
  recordDaemonStartIdentity,
  sendReplyInjectionSteps,
  SlackConnectionStateTracker,
  startReplyListener,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";

const STATE_DIR = join(stateHome, "state");
const STATE_FILE = join(STATE_DIR, "reply-listener-state.json");
const PID_FILE = join(STATE_DIR, "reply-listener.pid");

const configWith = (maxMessageLength: number, includePrefix = false) =>
  ({ includePrefix, maxMessageLength }) as unknown as ReplyListenerDaemonConfig;

beforeAll(() => {
  mkdirSync(STATE_DIR, { recursive: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  rmSync(PID_FILE, { force: true });
  rmSync(STATE_FILE, { force: true });
});

afterAll(() => {
  rmSync(stateHome, { recursive: true, force: true });
  delete process.env.OMC_HOME;
});

describe("Slack messages are injected only from authorized users", () => {
  const slackConfig = {
    includePrefix: false,
    maxMessageLength: 500,
    authorizedSlackUserIds: ["U_OWNER"],
  } as unknown as ReplyListenerDaemonConfig;

  beforeEach(() => {
    mocks.capturePaneContent.mockReturnValue("Claude Code session output");
    mocks.sendToPane.mockReturnValue(true);
  });

  const slackMessage = (user: string, text: string): string =>
    JSON.stringify({
      type: "events_api",
      envelope_id: "E1",
      payload: { event: { type: "message", user, text, ts: "1700000000.000100" } },
    });

  const processSlack = async (user: string, config: ReplyListenerDaemonConfig): Promise<boolean> => {
    const connection = new SlackConnectionStateTracker();
    connection.onAuthenticated();
    const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;
    const result = await processSlackSocketMessage(
      slackMessage(user, "hello"),
      connection,
      "%5",
      config,
      state,
      new RateLimiter(10),
    );
    return result.injected;
  };

  it("an authorized user's reply is injected (control)", async () => {
    await expect(processSlack("U_OWNER", slackConfig)).resolves.toBe(true);
    expect(mocks.sendToPane).toHaveBeenCalledTimes(1);
  });

  it("a user outside authorizedSlackUserIds is rejected and nothing reaches the pane", async () => {
    await expect(processSlack("U_ATTACKER", slackConfig)).resolves.toBe(false);
    expect(mocks.sendToPane).not.toHaveBeenCalled();
  });

  it("an empty authorizedSlackUserIds rejects every user (fail-closed)", async () => {
    const noOneAllowed = { ...slackConfig, authorizedSlackUserIds: [] } as unknown as ReplyListenerDaemonConfig;
    await expect(processSlack("U_OWNER", noOneAllowed)).resolves.toBe(false);
    expect(mocks.sendToPane).not.toHaveBeenCalled();
  });
});

describe("the daemon records its own start identity", () => {
  it("writes it to its state file and PID record, so a later state write keeps it", async () => {
    const state = {
      isRunning: true,
      pid: process.pid,
      startedAt: null,
      lastPollAt: null,
      telegramLastUpdateId: null,
      discordLastMessageId: null,
      messagesInjected: 0,
      errors: 0,
      generation: "gen-1",
    } as ReplyListenerState;
    writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, generation: "gen-1" }));
    writeFileSync(STATE_FILE, JSON.stringify(state));

    await recordDaemonStartIdentity(state);

    const identity = await getProcessStartIdentity(process.pid);
    expect(identity).toEqual(expect.any(String));
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8")).processStartIdentity).toBe(identity);
    expect(JSON.parse(readFileSync(PID_FILE, "utf-8"))).toEqual({
      pid: process.pid,
      generation: "gen-1",
      processStartIdentity: identity,
    });
  });
});

describe("starting the listener again resets the cursors unless OMC_REPLY_CARRY_CURSORS is 1", () => {
  const PREVIOUS_STATE = {
    isRunning: false,
    pid: null,
    startedAt: null,
    lastPollAt: null,
    telegramLastUpdateId: 4200,
    discordLastMessageId: "123456789012345678",
    feishuLastCreateTimeMs: 1700000000000,
    feishuLastMessageIds: ["om_1"],
    messagesInjected: 3,
    errors: 0,
  };

  beforeEach(() => {
    writeFileSync(STATE_FILE, JSON.stringify(PREVIOUS_STATE));
    mocks.spawn.mockReturnValue({ pid: 999999, unref: () => {} });
  });

  afterEach(() => {
    delete process.env.OMC_REPLY_CARRY_CURSORS;
  });

  it("default: the cursors start from null, so a restart does not replay the backlog", () => {
    const response = startReplyListener({} as ReplyListenerDaemonConfig);

    expect(response.success).toBe(true);
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8"))).toMatchObject({
      isRunning: true,
      pid: 999999,
      telegramLastUpdateId: null,
      discordLastMessageId: null,
    });
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8")).feishuLastCreateTimeMs).toBeUndefined();
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8")).feishuLastMessageIds).toBeUndefined();
  });

  it("switch on: telegram, discord and feishu cursors survive startReplyListener", () => {
    process.env.OMC_REPLY_CARRY_CURSORS = "1";

    const response = startReplyListener({} as ReplyListenerDaemonConfig);

    expect(response.success).toBe(true);
    expect(JSON.parse(readFileSync(STATE_FILE, "utf-8"))).toMatchObject({
      isRunning: true,
      pid: 999999,
      telegramLastUpdateId: 4200,
      discordLastMessageId: "123456789012345678",
      feishuLastCreateTimeMs: 1700000000000,
      feishuLastMessageIds: ["om_1"],
    });
  });
});

describe("literal reply text starts after -- in send-keys", () => {
  it("a reply that begins with a hyphen is passed to tmux after --", () => {
    mocks.tmuxExec.mockReturnValue("");
    const steps = buildReplyInjectionSteps("- use postgres instead", "discord", configWith(500));

    expect(sendReplyInjectionSteps("%5", steps)).toBe(true);
    expect(mocks.tmuxExec).toHaveBeenCalledWith(
      ["send-keys", "-t", "%5", "-l", "--", "- use postgres instead"],
      expect.anything(),
    );
  });
});

describe("the daemon environment forwards CLAUDE_CONFIG_DIR", () => {
  it("keeps the config directory of the profile that started the listener", () => {
    const configDir = join(stateHome, "claude-config");
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      expect(createMinimalDaemonEnv().CLAUDE_CONFIG_DIR).toBe(configDir);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
  });
});
