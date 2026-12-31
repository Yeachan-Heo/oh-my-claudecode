import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NotificationConfig, NotificationEvent } from "../types.js";
import { getWorkerEnv, recordableLaunchEnv } from "../../team/model-contract.js";
import { workerEnvironment } from "../../hooks/session-end/worker.js";
import { runnerEnvironment, type ActionRunContext } from "../../hooks/session-end/action-runner.js";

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

vi.mock("../hook-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hook-config.js")>()),
  getHookConfig: () => null,
  resetHookConfigCache: vi.fn(),
  mergeHookConfigIntoNotificationConfig: (_hook: unknown, config: unknown) => config,
}));

vi.mock("../session-registry.js", () => ({
  registerMessage: vi.fn(),
}));

import { notify } from "../index.js";

const QUIET_EVENTS: NotificationEvent[] = ["session-start", "session-idle", "session-stop", "session-end"];

describe("team worker stays quiet on lifecycle events only with OMC_TEAM_WORKER_NOTIFY=0", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv("OMC_TELEGRAM", "1");
    vi.stubEnv("OMC_TEAM_WORKER", "t/worker-1");
    vi.stubEnv("OMX_TEAM_WORKER", "");
    vi.stubEnv("OMC_TEAM_WORKER_NOTIFY", "0");
    mockConfig = {
      enabled: true,
      telegram: { enabled: true, botToken: "123456:ABCdef", chatId: "1" },
      events: {
        "session-stop": { enabled: true },
        "ask-user-question": { enabled: true },
      },
    };
    mockDispatchNotifications.mockResolvedValue({ event: "session-end", anySuccess: true, results: [] });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(QUIET_EVENTS)("%s returns null and dispatches nothing for a worker with the switch at 0", async (event) => {
    const result = await notify(event, { sessionId: "s-quiet" });

    expect(result).toBeNull();
    expect(mockDispatchNotifications).not.toHaveBeenCalled();
  });

  it.each(["ask-user-question", "approval-request"] as NotificationEvent[])(
    "%s still dispatches for a worker with the switch at 0",
    async (event) => {
      const result = await notify(event, { sessionId: "s-question" });

      expect(result).not.toBeNull();
      expect(mockDispatchNotifications).toHaveBeenCalledOnce();
    },
  );

  it("session-idle dispatches for a worker without the switch, as before", async () => {
    vi.stubEnv("OMC_TEAM_WORKER_NOTIFY", "");

    const result = await notify("session-idle", { sessionId: "s-no-switch" });

    expect(result).not.toBeNull();
    expect(mockDispatchNotifications).toHaveBeenCalledOnce();
  });

  it("session-idle dispatches for a worker with the switch at 1", async () => {
    vi.stubEnv("OMC_TEAM_WORKER_NOTIFY", "1");

    await notify("session-idle", { sessionId: "s-switch-one" });

    expect(mockDispatchNotifications).toHaveBeenCalledOnce();
  });

  it("session-idle dispatches for a leader with the switch at 0, since only a worker is quiet", async () => {
    vi.stubEnv("OMC_TEAM_WORKER", "");

    await notify("session-idle", { sessionId: "s-leader" });

    expect(mockDispatchNotifications).toHaveBeenCalledOnce();
  });

  it("OMX_TEAM_WORKER alone makes the process a worker", async () => {
    vi.stubEnv("OMC_TEAM_WORKER", "");
    vi.stubEnv("OMX_TEAM_WORKER", "t/worker-2");

    const result = await notify("session-idle", { sessionId: "s-omx" });

    expect(result).toBeNull();
    expect(mockDispatchNotifications).not.toHaveBeenCalled();
  });
});

describe("getWorkerEnv passes the team worker notify switch", () => {
  it("copies OMC_TEAM_WORKER_NOTIFY from the leader", () => {
    const workerEnv = getWorkerEnv("t", "worker-1", "claude", { OMC_TEAM_WORKER_NOTIFY: "0" });

    expect(workerEnv.OMC_TEAM_WORKER_NOTIFY).toBe("0");
  });

  it("does not set OMC_TEAM_WORKER_NOTIFY when the leader has none", () => {
    const workerEnv = getWorkerEnv("t", "worker-1", "claude", {});

    expect(workerEnv).not.toHaveProperty("OMC_TEAM_WORKER_NOTIFY");
  });
});

describe("launch record keeps the team worker notify switch", () => {
  it.each(["claude", "codex"] as const)("stores OMC_TEAM_WORKER_NOTIFY=0 for %s", (agentType) => {
    const { stored } = recordableLaunchEnv(agentType, { OMC_TEAM_WORKER_NOTIFY: "0" });

    expect(stored).toEqual({ OMC_TEAM_WORKER_NOTIFY: "0" });
  });

  it("a recovered worker gets OMC_TEAM_WORKER_NOTIFY=0 back from the record", () => {
    const { stored } = recordableLaunchEnv("claude", { OMC_TEAM_WORKER_NOTIFY: "0" });
    const workerEnv = getWorkerEnv("t", "worker-1", "claude", stored);

    expect(workerEnv.OMC_TEAM_WORKER_NOTIFY).toBe("0");
  });

  it("records nothing for the switch when the leader has none", () => {
    const { stored, namesOnly } = recordableLaunchEnv("claude", {});

    expect(stored).not.toHaveProperty("OMC_TEAM_WORKER_NOTIFY");
    expect(namesOnly).not.toContain("OMC_TEAM_WORKER_NOTIFY");
  });
});

describe("session-end environments pass the team worker switches", () => {
  let savedNotify: string | undefined;

  beforeEach(() => {
    vi.unstubAllEnvs();
    savedNotify = process.env.OMC_NOTIFY;
    delete process.env.OMC_NOTIFY;
    vi.stubEnv("OMC_TEAM_WORKER", "t/worker-1");
    vi.stubEnv("OMX_TEAM_WORKER", "t/worker-2");
    vi.stubEnv("OMC_TEAM_WORKER_NOTIFY", "0");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedNotify === undefined) delete process.env.OMC_NOTIFY;
    else process.env.OMC_NOTIFY = savedNotify;
  });

  it("workerEnvironment passes the worker identity and the notify switch", () => {
    const env = workerEnvironment();

    expect(env.OMC_TEAM_WORKER).toBe("t/worker-1");
    expect(env.OMX_TEAM_WORKER).toBe("t/worker-2");
    expect(env.OMC_TEAM_WORKER_NOTIFY).toBe("0");
  });

  it.each(["notification", "callback"])("runnerEnvironment passes the switches to the %s action", (actionName) => {
    const env = runnerEnvironment({ actionName, action: { payload: {} } } as unknown as ActionRunContext);

    expect(env.OMC_TEAM_WORKER).toBe("t/worker-1");
    expect(env.OMX_TEAM_WORKER).toBe("t/worker-2");
    expect(env.OMC_TEAM_WORKER_NOTIFY).toBe("0");
  });

  it("runnerEnvironment gives a team-cleanup action no notify switch", () => {
    const env = runnerEnvironment({ actionName: "team-cleanup", action: { payload: {} } } as unknown as ActionRunContext);

    expect(env).not.toHaveProperty("OMC_TEAM_WORKER_NOTIFY");
  });
});
