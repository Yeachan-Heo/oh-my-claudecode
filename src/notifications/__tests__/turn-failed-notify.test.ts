import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The platform stub: the dispatcher records the platforms it is asked to send to.
// dispatchNotifications(config, event, payload, platformMessages?, platforms?): platforms is the fifth argument.
type DispatchCall = [unknown, string, { message: string }, Map<string, string> | undefined, Set<string>];
const mockDispatch = vi.fn<(...args: DispatchCall) => Promise<unknown>>(async () => ({
  anySuccess: false,
  results: [],
}));
vi.mock("../dispatcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dispatcher.js")>()),
  dispatchNotifications: (...args: DispatchCall) => mockDispatch(...args),
}));

const mockGetNotificationConfig = vi.fn<() => unknown>();
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getNotificationConfig: () => mockGetNotificationConfig(),
}));

// The chats the running daemon's channel stream writes text blocks to, as `<platform>|<target>`.
const mockStreamTargets = vi.fn<() => string[]>(() => []);
vi.mock("../reply-listener.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reply-listener.js")>()),
  activeStreamBlockTargets: () => mockStreamTargets(),
}));

vi.mock("../tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tmux.js")>()),
  getCurrentTmuxPaneId: () => "%42",
  getCurrentTmuxSession: () => "main",
}));

import { notify } from "../index.js";

const TELEGRAM = { enabled: true, botToken: "123:TOKEN", chatId: "42" };
const SLACK_BOT = { enabled: true, botToken: "xoxb-T", channelId: "C2" };
const CONFIG = {
  enabled: true,
  telegram: TELEGRAM,
  "slack-bot": SLACK_BOT,
  events: { "turn-failed": { enabled: true } },
};
const FAILED = { sessionId: "s", projectPath: "/tmp/test", reason: "API Error: 529 overloaded" };

const ENV_KEYS = ["HOME", "USERPROFILE", "OMC_TELEGRAM", "OMC_SLACK", "OMC_CHANNEL_STREAM"] as const;

/** The platforms the dispatcher was asked to send to by the one call the test made. */
function sentPlatforms(): string[] {
  expect(mockDispatch).toHaveBeenCalledTimes(1);
  return [...mockDispatch.mock.calls[0][4]].sort();
}

describe("turn-failed is sent only when its entry is enabled", () => {
  let fixtureHome: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    fixtureHome = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-turn-failed-")));
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.HOME = fixtureHome;
    process.env.USERPROFILE = fixtureHome;
    process.env.OMC_TELEGRAM = "1";
    process.env.OMC_SLACK = "1";
    delete process.env.OMC_CHANNEL_STREAM;
    vi.clearAllMocks();
    mockGetNotificationConfig.mockReturnValue(CONFIG);
    mockStreamTargets.mockReturnValue([]);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(fixtureHome, { recursive: true, force: true });
  });

  it("sends nothing when the config has no turn-failed entry", async () => {
    mockGetNotificationConfig.mockReturnValue({ ...CONFIG, events: undefined });

    const result = await notify("turn-failed", FAILED);

    expect(result).toBeNull();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it("sends once to every enabled chat when the entry is enabled and no stream runs", async () => {
    await notify("turn-failed", FAILED);

    expect(sentPlatforms()).toEqual(["slack-bot", "telegram"]);
    expect(mockDispatch.mock.calls[0][2].message).toContain("API Error: 529 overloaded");
  });

  it("sends to every chat when the session streams but the daemon writes to no chat", async () => {
    process.env.OMC_CHANNEL_STREAM = "progress,blocks";

    await notify("turn-failed", FAILED);

    expect(sentPlatforms()).toEqual(["slack-bot", "telegram"]);
  });

  it("leaves out the Telegram chat the stream writes to and still sends to Slack", async () => {
    process.env.OMC_CHANNEL_STREAM = "blocks";
    mockStreamTargets.mockReturnValue(["telegram|123:42"]);

    await notify("turn-failed", FAILED);

    expect(sentPlatforms()).toEqual(["slack-bot"]);
  });

  it("leaves out the Slack chat the stream writes to and still sends to Telegram", async () => {
    process.env.OMC_CHANNEL_STREAM = "blocks";
    mockStreamTargets.mockReturnValue(["slack-bot|C2"]);

    await notify("turn-failed", FAILED);

    expect(sentPlatforms()).toEqual(["telegram"]);
  });

  it("sends to Telegram when the stream writes to another Telegram chat", async () => {
    process.env.OMC_CHANNEL_STREAM = "blocks";
    mockStreamTargets.mockReturnValue(["telegram|123:99"]);

    await notify("turn-failed", FAILED);

    expect(sentPlatforms()).toEqual(["slack-bot", "telegram"]);
  });

  it("sends to Telegram when the failed session has no stream, though the daemon writes to that chat", async () => {
    mockStreamTargets.mockReturnValue(["telegram|123:42"]);

    await notify("turn-failed", FAILED);

    expect(sentPlatforms()).toEqual(["slack-bot", "telegram"]);
  });

  it("keeps the chat the stream writes to when the caller defers the stream", async () => {
    process.env.OMC_CHANNEL_STREAM = "blocks";
    mockStreamTargets.mockReturnValue(["telegram|123:42"]);

    await notify("turn-failed", { ...FAILED, streamDeferred: true });

    expect(sentPlatforms()).toEqual(["slack-bot", "telegram"]);
  });
});
