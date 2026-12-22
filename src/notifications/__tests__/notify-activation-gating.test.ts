import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NotificationConfig } from "../types.js";

const mockDispatchNotifications = vi.fn();
vi.mock("../dispatcher.js", () => ({
  dispatchNotifications: (...args: unknown[]) => mockDispatchNotifications(...args),
}));

// The real activation and verbosity rules run; only the config source is replaced.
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

describe("notify() dispatches only to platforms activated by OMC_* switches", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv("OMC_TELEGRAM", "1");
    vi.stubEnv("OMC_DISCORD", "0");
    mockConfig = {
      enabled: true,
      telegram: { enabled: true, botToken: "123456:ABCdef", chatId: "1" },
      discord: { enabled: true, webhookUrl: "https://discord.com/api/webhooks/1/a" },
    };
    mockDispatchNotifications.mockResolvedValue({
      event: "session-end",
      anySuccess: true,
      results: [],
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("passes only the telegram platform, not the enabled but unactivated discord, to dispatch", async () => {
    await notify("session-end", { sessionId: "sess-activation-gate" });

    expect(mockDispatchNotifications).toHaveBeenCalledOnce();
    expect(mockDispatchNotifications.mock.calls[0][4]).toEqual(new Set(["telegram"]));
  });
});
