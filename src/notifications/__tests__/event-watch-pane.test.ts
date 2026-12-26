import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

vi.mock("../../hooks/background-notifications.js", () => ({
  dispatchNotificationInBackground: vi.fn(),
}));

// The real verbosity and enablement rules run; only the config source is replaced.
let mockConfig: NotificationConfig | null = null;
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getNotificationConfig: () => mockConfig,
}));

// The pane is the one the process runs in: TMUX_PANE, as in a real tmux session.
vi.mock("../tmux.js", () => ({
  getCurrentTmuxSession: () => null,
  getCurrentTmuxPaneId: () => process.env.TMUX_PANE ?? null,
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

import { registerMessage } from "../session-registry.js";
import { notify } from "../index.js";

const CONFIG: NotificationConfig = {
  enabled: true,
  webhook: { enabled: true, url: "https://example.test/webhook" },
  events: { "github-pr": { enabled: true }, "session-end": { enabled: true } },
};

function dispatchedPayload(): { tmuxPaneId?: string } {
  return mockDispatchNotifications.mock.calls[0][2] as { tmuxPaneId?: string };
}

beforeEach(() => {
  vi.stubEnv("TMUX_PANE", "%4");
  // A platform sends only when its OMC_* switch is set (config.ts isPlatformActivated); without it
  // isEventEnabled is false and notify returns before dispatch.
  vi.stubEnv("OMC_WEBHOOK", "1");
  mockConfig = CONFIG;
  mockDispatchNotifications.mockReset();
  mockDispatchNotifications.mockResolvedValue({
    anySuccess: true,
    results: [{ platform: "telegram", success: true, messageId: "9001" }],
  });
  vi.mocked(registerMessage).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("event-watch events and the pane of the process that sends them", () => {
  it("does not take the watcher's pane as the reply target of an event-watch event", async () => {
    await notify("github-pr", {
      sessionId: "event-watch",
      eventId: "gh:owner/app:pr:7:MERGED:2026-12-22T10:00:00Z",
      projectName: "owner/app",
      contextSummary: "pull request 7 merged",
      timestamp: "2026-12-22T10:00:00.000Z",
    });
    expect(mockDispatchNotifications).toHaveBeenCalledTimes(1);
    expect(dispatchedPayload().tmuxPaneId).toBeUndefined();
    expect(registerMessage).not.toHaveBeenCalled();
  });

  it("still registers the pane of a chat event that takes a reply", async () => {
    await notify("session-end", { sessionId: "s1", projectName: "app" });
    expect(mockDispatchNotifications).toHaveBeenCalledTimes(1);
    expect(dispatchedPayload().tmuxPaneId).toBe("%4");
    expect(registerMessage).toHaveBeenCalledWith(
      expect.objectContaining({ platform: "telegram", messageId: "9001", tmuxPaneId: "%4" }),
    );
  });
});
