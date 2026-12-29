import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NotificationConfig } from "../types.js";

// Only dispatch, the config source and tmux are replaced. notify and the session registry are real.
const mockDispatchNotifications = vi.fn();
vi.mock("../dispatcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dispatcher.js")>()),
  dispatchNotifications: (...args: unknown[]) => mockDispatchNotifications(...args),
}));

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

import { notify } from "../index.js";
import { lookupByMessageId } from "../session-registry.js";

describe("notify() writes the thread id of a sent message to the registry", () => {
  let registryDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    registryDir = mkdtempSync(join(tmpdir(), "omc-notify-thread-"));
    vi.stubEnv("OMC_TEST_REGISTRY_DIR", registryDir);
    vi.stubEnv("OMC_TELEGRAM", "1");
    mockConfig = {
      enabled: true,
      telegram: { enabled: true, botToken: "123456:ABCdef", chatId: "1" },
    };
    mockDispatchNotifications.mockResolvedValue({
      event: "session-end",
      anySuccess: true,
      results: [{ platform: "telegram", success: true, messageId: "msg-1", threadId: "thread-1" }],
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(registryDir, { recursive: true, force: true });
  });

  it("finds the session by the thread id that dispatch returned, so a reply in that thread reaches it", async () => {
    await notify("session-end", { sessionId: "sess-thread", tmuxPaneId: "%1", projectPath: "/test/project" });

    expect(lookupByMessageId("telegram", "thread-1")).toMatchObject({
      sessionId: "sess-thread",
      messageId: "msg-1",
      threadId: "thread-1",
    });
  });
});
