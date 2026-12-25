import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NotificationConfig } from "../types.js";

const mockDispatchNotifications = vi.fn();
vi.mock("../dispatcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dispatcher.js")>()),
  dispatchNotifications: (...args: unknown[]) => mockDispatchNotifications(...args),
  sendDiscord: vi.fn(),
  sendDiscordBot: vi.fn(),
  sendTelegram: vi.fn(),
  sendSlack: vi.fn(),
  sendSlackBot: vi.fn(),
  sendWebhook: vi.fn(),
}));

const mockBackgroundNotify = vi.fn();
vi.mock("../../hooks/background-notifications.js", () => ({
  dispatchNotificationInBackground: (...args: unknown[]) => mockBackgroundNotify(...args),
}));

// The real verbosity and enablement rules run; only the config source is replaced.
let mockConfig: NotificationConfig | null = null;
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getNotificationConfig: () => mockConfig,
}));

vi.mock("../tmux.js", () => ({
  getCurrentTmuxSession: () => null,
  getCurrentTmuxPaneId: () => null,
  getTeamTmuxSessions: () => [],
  formatTmuxInfo: () => null,
}));

vi.mock("../hook-config.js", () => ({
  getHookConfig: () => null,
  resolveEventTemplate: () => undefined,
  resetHookConfigCache: vi.fn(),
  mergeHookConfigIntoNotificationConfig: (_hook: unknown, config: unknown) => config,
}));

vi.mock("../session-registry.js", () => ({
  registerMessage: vi.fn(),
}));

import { notify } from "../index.js";
import { formatNotification } from "../formatter.js";
import { processPreCompact, type PreCompactInput } from "../../hooks/pre-compact/index.js";
import { setOffRecord } from "../../../scripts/lib/off-record-gate.mjs";

const baseConfig: NotificationConfig = {
  enabled: true,
  webhook: { enabled: true, url: "https://example.test/webhook" },
};

describe("compaction notification formatting", () => {
  it("names the start of a compaction and its trigger", () => {
    const message = formatNotification({
      event: "compact-start",
      sessionId: "s1",
      message: "",
      timestamp: "2026-12-18T00:00:00.000Z",
      compactTrigger: "auto",
    });
    expect(message).toContain("compaction started");
    expect(message).toContain("auto");
  });
});

describe("compaction notification gating", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    // The webhook platform counts as active only with OMC_WEBHOOK=1 (real isEventEnabled runs here).
    vi.stubEnv("OMC_WEBHOOK", "1");
    mockConfig = null;
    mockDispatchNotifications.mockResolvedValue({
      anySuccess: true,
      results: [{ platform: "webhook", success: true }],
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends nothing under the default session verbosity without an explicit event switch", async () => {
    mockConfig = baseConfig;
    const result = await notify("compact-start", { sessionId: "s1", compactTrigger: "auto" });
    expect(result).toBeNull();
    expect(mockDispatchNotifications).not.toHaveBeenCalled();
  });

  it("sends one notification for an explicitly enabled compact-start", async () => {
    mockConfig = { ...baseConfig, events: { "compact-start": { enabled: true } } };
    await notify("compact-start", { sessionId: "s1", compactTrigger: "auto" });
    expect(mockDispatchNotifications).toHaveBeenCalledTimes(1);
    expect(mockDispatchNotifications).toHaveBeenCalledWith(
      expect.anything(),
      "compact-start",
      expect.objectContaining({ event: "compact-start", message: expect.stringContaining("compaction started") }),
      undefined,
      new Set(["webhook"]),
    );
  });

  it("sends no compaction notice at verbose verbosity without an explicit switch", async () => {
    mockConfig = { ...baseConfig, verbosity: "verbose" };
    const result = await notify("compact-start", { sessionId: "s1", compactTrigger: "auto" });
    expect(result).toBeNull();
    expect(mockDispatchNotifications).not.toHaveBeenCalled();
  });

  it("sends compact-start with OMC_NOTIFY_COMPACTION=1 at any verbosity and nothing without it", async () => {
    mockConfig = { ...baseConfig, verbosity: "agent" };
    await notify("compact-start", { sessionId: "s1", compactTrigger: "auto" });
    expect(mockDispatchNotifications).not.toHaveBeenCalled();

    vi.stubEnv("OMC_NOTIFY_COMPACTION", "1");
    for (const verbosity of ["session", "agent", "verbose"] as const) {
      mockConfig = { ...baseConfig, verbosity };
      await notify("compact-start", { sessionId: "s1", compactTrigger: "auto" });
    }
    expect(mockDispatchNotifications).toHaveBeenCalledTimes(3);
  });

  it("sends nothing when OMC_NOTIFY=0, even with an explicit switch", async () => {
    mockConfig = { ...baseConfig, events: { "compact-start": { enabled: true } } };
    vi.stubEnv("OMC_NOTIFY", "0");
    const result = await notify("compact-start", { sessionId: "s1", compactTrigger: "auto" });
    expect(result).toBeNull();
    expect(mockDispatchNotifications).not.toHaveBeenCalled();
  });
});

describe("PreCompact compact-start dispatch", () => {
  let cwd: string;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    mockConfig = baseConfig;
    cwd = mkdtempSync(join(tmpdir(), "omc-compact-notify-"));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  const input = (): PreCompactInput => ({
    session_id: "s1",
    transcript_path: "",
    cwd,
    permission_mode: "default",
    hook_event_name: "PreCompact",
    trigger: "auto",
  });

  it("spawns no notification child with the switch off, even at verbose verbosity", async () => {
    mockConfig = { ...baseConfig, verbosity: "verbose" };
    await processPreCompact(input());
    expect(mockBackgroundNotify).not.toHaveBeenCalled();
  });

  it("spawns no notification child for an off-record session, even with the switch on", async () => {
    // Regression: PreCompact dispatched compact-start without the off-record gate that the bridge applies.
    vi.stubEnv("OMC_NOTIFY_COMPACTION", "1");
    vi.stubEnv("OMC_OFF_RECORD", "1");
    vi.stubEnv("OMC_JEV_LOG_DIR", join(cwd, "jev-logs"));
    setOffRecord({ sessionId: "s1", offRecord: true });
    await processPreCompact(input());
    expect(mockBackgroundNotify).not.toHaveBeenCalled();
  });

  it("dispatches one compact-start in the background with OMC_NOTIFY_COMPACTION=1", async () => {
    vi.stubEnv("OMC_NOTIFY_COMPACTION", "1");
    await processPreCompact(input());
    expect(mockBackgroundNotify).toHaveBeenCalledTimes(1);
    expect(mockBackgroundNotify).toHaveBeenCalledWith(
      "compact-start",
      expect.objectContaining({ sessionId: "s1", compactTrigger: "auto", projectPath: cwd }),
    );
  });
});
