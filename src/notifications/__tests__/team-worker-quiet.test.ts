import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NotificationConfig, NotificationEvent } from "../types.js";
import { getWorkerEnv, recordableLaunchEnv } from "../../team/model-contract.js";
import { workerEnvironment } from "../../hooks/session-end/worker.js";
import { runnerEnvironment, type ActionRunContext } from "../../hooks/session-end/action-runner.js";
import { prepareCoreManifest } from "../../hooks/session-end/cleanup-manifest.js";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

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
    vi.stubEnv("OMC_TEAM_WORKER", "team-a/worker-1");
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
    vi.stubEnv("OMX_TEAM_WORKER", "team-a/worker-2");

    const result = await notify("session-idle", { sessionId: "s-omx" });

    expect(result).toBeNull();
    expect(mockDispatchNotifications).not.toHaveBeenCalled();
  });
});

describe("getWorkerEnv passes the team worker notify switch", () => {
  it("copies OMC_TEAM_WORKER_NOTIFY from the leader", () => {
    const workerEnv = getWorkerEnv("team-a", "worker-1", "claude", { OMC_TEAM_WORKER_NOTIFY: "0" });

    expect(workerEnv.OMC_TEAM_WORKER_NOTIFY).toBe("0");
  });

  it("does not set OMC_TEAM_WORKER_NOTIFY when the leader has none", () => {
    const workerEnv = getWorkerEnv("team-a", "worker-1", "claude", {});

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
    const workerEnv = getWorkerEnv("team-a", "worker-1", "claude", stored);

    expect(workerEnv.OMC_TEAM_WORKER_NOTIFY).toBe("0");
  });

  it("records nothing for the switch when the leader has none", () => {
    const { stored, namesOnly } = recordableLaunchEnv("claude", {});

    expect(stored).not.toHaveProperty("OMC_TEAM_WORKER_NOTIFY");
    expect(namesOnly).not.toContain("OMC_TEAM_WORKER_NOTIFY");
  });
});

describe("session-end environments take the team worker switches from the job", () => {
  const TEAM_KEYS = ["OMC_TEAM_WORKER", "OMX_TEAM_WORKER", "OMC_TEAM_WORKER_NOTIFY"] as const;
  const WORKER_ENV = { OMC_TEAM_WORKER: "team-a/worker-1", OMX_TEAM_WORKER: "team-a/worker-2", OMC_TEAM_WORKER_NOTIFY: "0" };
  let savedTeam: Record<string, string | undefined> = {};
  let savedNotify: string | undefined;
  let stateRoot = "";
  let projectRoot = "";

  beforeEach(() => {
    vi.unstubAllEnvs();
    savedTeam = Object.fromEntries(TEAM_KEYS.map((key) => [key, process.env[key]]));
    savedNotify = process.env.OMC_NOTIFY;
    delete process.env.OMC_NOTIFY;
    stateRoot = mkdtempSync(join(tmpdir(), "team-worker-quiet-state-"));
    projectRoot = mkdtempSync(join(tmpdir(), "team-worker-quiet-project-"));
    vi.stubEnv("OMC_STATE_DIR", stateRoot);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const key of TEAM_KEYS) {
      if (savedTeam[key] === undefined) delete process.env[key];
      else process.env[key] = savedTeam[key];
    }
    if (savedNotify === undefined) delete process.env.OMC_NOTIFY;
    else process.env.OMC_NOTIFY = savedNotify;
    rmSync(stateRoot, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  });

  /** The process of a session that is a quiet team worker. */
  function asWorker(): void {
    asLeader();
    for (const [key, value] of Object.entries(WORKER_ENV)) vi.stubEnv(key, value);
  }

  /** The process of a leader, or of a worker started by another session: no team identity in its environment. */
  function asLeader(): void {
    for (const key of TEAM_KEYS) delete process.env[key];
  }

  /** A fresh project per manifest, so every test writes its own job. */
  function project(): string {
    return mkdtempSync(join(projectRoot, "p-"));
  }

  it("workerEnvironment passes no team worker identity or switch", () => {
    asWorker();

    const env = workerEnvironment();

    for (const key of TEAM_KEYS) expect(env).not.toHaveProperty(key);
  });

  it("the manifest records the switches of the ending session on the notifying actions only", () => {
    asWorker();

    const job = prepareCoreManifest(project(), "worker-ended", {});

    expect(job?.actions.callback.payload.teamWorkerEnvironment).toEqual(WORKER_ENV);
    expect(job?.actions.notification.payload.teamWorkerEnvironment).toEqual(WORKER_ENV);
    expect(job?.actions["team-cleanup"].payload).not.toHaveProperty("teamWorkerEnvironment");
  });

  it.each(["notification", "callback"] as const)("a worker's job run from a leader's environment stays quiet (%s)", (actionName) => {
    asWorker();
    const job = prepareCoreManifest(project(), "worker-run", {});
    asLeader();

    const env = runnerEnvironment({ actionName, action: job?.actions[actionName] } as unknown as ActionRunContext);

    expect(env).toMatchObject(WORKER_ENV);
  });

  it.each(["notification", "callback"] as const)("a leader's job run from a quiet worker's environment still sends (%s)", (actionName) => {
    asLeader();
    const job = prepareCoreManifest(project(), "leader-run", {});
    asWorker();

    const env = runnerEnvironment({ actionName, action: job?.actions[actionName] } as unknown as ActionRunContext);

    for (const key of TEAM_KEYS) expect(env).not.toHaveProperty(key);
  });

  it("a job without the switches is not a worker, whatever the environment", () => {
    asWorker();

    const env = runnerEnvironment({ actionName: "callback", action: { payload: {} } } as unknown as ActionRunContext);

    for (const key of TEAM_KEYS) expect(env).not.toHaveProperty(key);
  });

  it("runnerEnvironment gives a team-cleanup action no team worker switch", () => {
    asWorker();

    const env = runnerEnvironment({ actionName: "team-cleanup", action: { payload: { teamWorkerEnvironment: WORKER_ENV } } } as unknown as ActionRunContext);

    for (const key of TEAM_KEYS) expect(env).not.toHaveProperty(key);
  });
});
