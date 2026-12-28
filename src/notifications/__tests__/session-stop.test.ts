import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The platform stub: the dispatcher records the message it would send.
type DispatchCall = [unknown, string, { message: string }, unknown];
const mockDispatch = vi.fn<(...args: DispatchCall) => Promise<unknown>>(async () => ({
  anySuccess: false,
  results: [],
}));
vi.mock("../dispatcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dispatcher.js")>()),
  dispatchNotifications: (...args: DispatchCall) => mockDispatch(...args),
}));

const CONFIG = {
  enabled: true,
  "discord-bot": { enabled: true, botToken: "test-token", channelId: "test-channel" },
};
const mockGetNotificationConfig = vi.fn<() => unknown>(() => CONFIG);
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getNotificationConfig: () => mockGetNotificationConfig(),
  isEventEnabled: () => true,
}));

vi.mock("../tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tmux.js")>()),
  getCurrentTmuxPaneId: () => "%42",
  getCurrentTmuxSession: () => "main",
}));

import { notify } from "../index.js";
import { formatNotification } from "../formatter.js";
import { isEventAllowedByVerbosity } from "../config.js";

const STOP = { sessionId: "s", activeMode: "ralph", iteration: 2, maxIterations: 10 };

describe("session-stop formatting", () => {
  it("names the mode and the iteration out of the maximum", () => {
    const message = formatNotification({
      event: "session-stop",
      sessionId: "s",
      message: "",
      timestamp: new Date("2026-12-26T12:00:00Z").toISOString(),
      projectPath: "/tmp/test",
      activeMode: "ralph",
      iteration: 2,
      maxIterations: 10,
    });
    expect(message).toContain("# Session Continuing");
    expect(message).toContain("**Mode:** ralph");
    expect(message).toContain("**Iteration:** 2/10");
  });

  it("is kept at the minimal verbosity level", () => {
    expect(isEventAllowedByVerbosity("minimal", "session-stop")).toBe(true);
  });
});

describe("session-stop is sent only when its entry is enabled", () => {
  let fixtureHome: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    fixtureHome = mkdtempSync(join(tmpdir(), "omc-session-stop-"));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = fixtureHome;
    process.env.USERPROFILE = fixtureHome;
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    rmSync(fixtureHome, { recursive: true, force: true });
  });

  it("sends nothing when the config has no session-stop entry", async () => {
    mockGetNotificationConfig.mockReturnValue(CONFIG);
    const result = await notify("session-stop", STOP);
    expect(result).toBeNull();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it("sends once when the session-stop entry is enabled", async () => {
    mockGetNotificationConfig.mockReturnValue({ ...CONFIG, events: { "session-stop": { enabled: true } } });
    await notify("session-stop", STOP);
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(mockDispatch.mock.calls[0][2].message).toContain("**Iteration:** 2/10");
  });
});
