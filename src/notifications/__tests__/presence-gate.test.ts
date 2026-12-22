import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getGlobalOmcStateRoot } from "../../utils/paths.js";

vi.mock("../session-registry.js", () => ({
  registerMessage: vi.fn(),
}));

vi.mock("../tmux.js", () => ({
  getCurrentTmuxPaneId: () => "%42",
  getCurrentTmuxSession: () => "main",
  getTeamTmuxSessions: () => [],
  formatTmuxInfo: () => null,
}));

const mockGetNotificationConfig = vi.fn<(profileName?: string) => unknown>();
// The real validators stay in place: dispatch reads validateMention and the Slack validators from config.js.
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getNotificationConfig: (profileName?: string) => mockGetNotificationConfig(profileName),
  isEventEnabled: () => true,
  getEnabledPlatforms: () => ["discord"],
  getVerbosity: () => "session",
  getTmuxTailLines: () => 15,
  isEventAllowedByVerbosity: () => true,
  isCompactionEventSwitchedOn: () => false,
  shouldIncludeTmuxTail: () => false,
  parseMentionAllowedMentions: () => ({ users: undefined, roles: undefined }),
}));

import { notify } from "../index.js";

const DISCORD_CONFIG = {
  enabled: true,
  discord: { enabled: true, webhookUrl: "https://discord.com/api/webhooks/1/token" },
};

const PRESENCE_KEYS = [
  "OMC_PRESENCE_CMD",
  "OMC_PRESENCE_GATE",
  "OMC_PRESENCE_PROFILE_ACTIVE",
  "OMC_PRESENCE_PROFILE_AWAY",
  "OMC_PRESENCE_SKIP_EVENTS",
  "OMC_NOTIFY_PROFILE",
  "OMC_NOTIFY",
  "TMUX",
  "DISPLAY",
] as const;

const fetchMock = vi.fn(async (): Promise<Response> => new Response(null, { status: 204 }));

describe("notify() presence gate and profile choice", () => {
  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), "omc-presence-gate-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    for (const key of PRESENCE_KEYS) vi.stubEnv(key, "");
    mockGetNotificationConfig.mockReset();
    mockGetNotificationConfig.mockReturnValue(DISCORD_CONFIG);
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("skips session-idle while the user is active and writes one log line", async () => {
    vi.stubEnv("OMC_PRESENCE_GATE", "1");
    vi.stubEnv("OMC_PRESENCE_CMD", "echo 3");
    const result = await notify("session-idle", { sessionId: "s1" });

    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    // The line goes to the state directory, where a detached sender leaves it for the user to find.
    const log = readFileSync(join(getGlobalOmcStateRoot(), "presence-gate.log"), "utf-8").trim().split("\n");
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("skipped session-idle");
  });

  it("sends session-idle when the user is away", async () => {
    vi.stubEnv("OMC_PRESENCE_GATE", "1");
    vi.stubEnv("OMC_PRESENCE_CMD", "echo 900");

    const result = await notify("session-idle", { sessionId: "s1" });

    expect(result).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends session-idle when presence is unknown", async () => {
    vi.stubEnv("OMC_PRESENCE_GATE", "1");
    vi.stubEnv("OMC_PRESENCE_CMD", "false");

    const result = await notify("session-idle", { sessionId: "s1" });

    expect(result).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never skips ask-user-question, even when the user is active", async () => {
    vi.stubEnv("OMC_PRESENCE_GATE", "1");
    vi.stubEnv("OMC_PRESENCE_CMD", "echo 3");
    vi.stubEnv("OMC_PRESENCE_SKIP_EVENTS", "session-idle,ask-user-question");

    const result = await notify("ask-user-question", { sessionId: "s1" });

    expect(result).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not gate anything while OMC_PRESENCE_GATE is off", async () => {
    vi.stubEnv("OMC_PRESENCE_CMD", "echo 3");

    const result = await notify("session-idle", { sessionId: "s1" });

    expect(result).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends with the profile of the presence state when no profile is given", async () => {
    vi.stubEnv("OMC_PRESENCE_CMD", "echo 900");
    vi.stubEnv("OMC_PRESENCE_PROFILE_ACTIVE", "work");
    vi.stubEnv("OMC_PRESENCE_PROFILE_AWAY", "tel");

    const result = await notify("session-idle", { sessionId: "s1" });

    expect(mockGetNotificationConfig).toHaveBeenCalledWith("tel");
    expect(result).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gates a session-end notification on the reading the job passed, without reading the source", async () => {
    vi.stubEnv("OMC_PRESENCE_GATE", "1");
    vi.stubEnv("OMC_PRESENCE_SKIP_EVENTS", "session-end");
    vi.stubEnv("OMC_PRESENCE_CMD", "sleep 30");

    const result = await notify("session-end", {
      sessionId: "presence-passed-active",
      presence: { state: "active", source: "cmd", idleSeconds: 3 },
    });

    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a session-end notification with an unknown reading while the source hangs", async () => {
    vi.stubEnv("OMC_PRESENCE_GATE", "1");
    vi.stubEnv("OMC_PRESENCE_SKIP_EVENTS", "session-end");
    vi.stubEnv("OMC_PRESENCE_CMD", "sleep 30");

    await notify("session-end", {
      sessionId: "presence-passed-unknown",
      presence: { state: "unknown", source: "none" },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses the active profile while the user is at the terminal", async () => {
    vi.stubEnv("OMC_PRESENCE_CMD", "echo 3");
    vi.stubEnv("OMC_PRESENCE_PROFILE_ACTIVE", "work");
    vi.stubEnv("OMC_PRESENCE_PROFILE_AWAY", "tel");

    await notify("session-end", { sessionId: "s1" });

    expect(mockGetNotificationConfig).toHaveBeenCalledWith("work");
  });

  it("keeps an explicit profile over the presence choice", async () => {
    vi.stubEnv("OMC_PRESENCE_CMD", "echo 900");
    vi.stubEnv("OMC_PRESENCE_PROFILE_ACTIVE", "work");
    vi.stubEnv("OMC_PRESENCE_PROFILE_AWAY", "tel");

    await notify("session-end", { sessionId: "s1", profileName: "explicit" });

    expect(mockGetNotificationConfig).toHaveBeenCalledWith("explicit");
  });
});
