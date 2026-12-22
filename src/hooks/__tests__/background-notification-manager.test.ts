import { describe, it, expect, vi, beforeEach } from "vitest";
import type { BackgroundManager, BackgroundTask } from "../../features/background-agent/index.js";
import {
  createBackgroundNotificationHook,
  processBackgroundNotification,
} from "../background-notification/index.js";

const { globalManager } = vi.hoisted(() => ({
  globalManager: {
    getPendingNotifications: vi.fn((_sessionId: string) => [] as BackgroundTask[]),
    clearNotifications: vi.fn((_sessionId: string) => undefined),
    markForNotification: vi.fn((_task: BackgroundTask) => undefined),
    getTask: vi.fn((_id: string) => undefined as BackgroundTask | undefined),
  },
}));

vi.mock("../../features/background-agent/index.js", () => ({
  getBackgroundManager: () => globalManager,
}));

// A non-singleton manager holding one completed task of session s1.
function injectedManager(): BackgroundManager {
  const tasks = new Map<string, BackgroundTask>();
  const pending = new Map<string, BackgroundTask[]>();
  const task = {
    id: "t1",
    sessionId: "s1",
    parentSessionId: "s1",
    description: "port the parser",
    prompt: "port",
    agent: "executor",
    status: "completed",
    startedAt: new Date(0),
    result: "done",
  } as unknown as BackgroundTask;
  tasks.set(task.id, task);
  return {
    getTask: (id: string) => tasks.get(id),
    markForNotification: (t: BackgroundTask) => {
      pending.set(t.parentSessionId, [...(pending.get(t.parentSessionId) ?? []), t]);
    },
    getPendingNotifications: (sessionId: string) => pending.get(sessionId) ?? [],
    clearNotifications: (sessionId: string) => {
      pending.delete(sessionId);
    },
  } as unknown as BackgroundManager;
}

describe("background-notification hook uses the manager it was created with", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("event() marks and reports a task of the injected manager, not of the global singleton", async () => {
    const hook = createBackgroundNotificationHook(injectedManager());
    const out = await hook.event({ sessionId: "s1", event: { type: "task.completed", properties: { taskId: "t1" } } });
    expect(out.notificationCount).toBe(1);
    expect(out.message).toBeDefined();
    expect(globalManager.getPendingNotifications).not.toHaveBeenCalled();
  });

  it("event() without an event reads the pending notifications of the injected manager and clears them there", async () => {
    const custom = injectedManager();
    custom.markForNotification(custom.getTask("t1") as BackgroundTask);
    const hook = createBackgroundNotificationHook(custom);
    const out = await hook.event({ sessionId: "s1" });
    expect(out.notificationCount).toBe(1);
    expect(custom.getPendingNotifications("s1")).toEqual([]);
    expect(globalManager.clearNotifications).not.toHaveBeenCalled();
  });

  it("without a manager argument processBackgroundNotification still uses the global singleton", () => {
    const out = processBackgroundNotification({ sessionId: "s1" });
    expect(globalManager.getPendingNotifications).toHaveBeenCalledWith("s1");
    expect(out).toEqual({ continue: true });
  });
});
