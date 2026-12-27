import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NotificationConfig } from "../types.js";
import type { HookNotificationConfig } from "../hook-config-types.js";

const mockDispatchNotifications = vi.fn();
vi.mock("../dispatcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dispatcher.js")>()),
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

// The real template cascade runs; only the hook config source is replaced.
let mockHookConfig: HookNotificationConfig | null = null;
vi.mock("../hook-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hook-config.js")>()),
  getHookConfig: () => mockHookConfig,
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

  it("gives an activated chat adapter its hook template: the platform override, then the event template", async () => {
    vi.stubEnv("OMC_NTFY", "1");
    vi.stubEnv("OMC_MATRIX", "1");
    mockHookConfig = {
      version: 1,
      enabled: true,
      events: {
        "session-end": {
          enabled: true,
          template: "Event {{event}}",
          platforms: { ntfy: { template: "Ntfy {{event}}" } },
        },
      },
    };
    try {
      await notify("session-end", { sessionId: "sess-template" });
    } finally {
      mockHookConfig = null;
    }

    expect(mockDispatchNotifications).toHaveBeenCalledOnce();
    const platformMessages = mockDispatchNotifications.mock.calls[0][3] as Map<string, string>;
    expect(platformMessages.get("ntfy")).toBe("Ntfy session-end");
    expect(platformMessages.get("matrix")).toBe("Event session-end");
  });
});
