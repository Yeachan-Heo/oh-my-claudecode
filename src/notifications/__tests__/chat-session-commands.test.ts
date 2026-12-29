import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { teleportCommand } from "../../cli/commands/teleport.js";
import { tmuxExec } from "../../cli/tmux-utils.js";
import {
  launchChatTask,
  parseSessionCommand,
  runSessionCommand,
  type SessionCommandDeps,
} from "../chat-session-commands.js";
import { readChatTasks, selectedChatTask, activeTasks, addChatTask, updateChatTasks } from "../chat-tasks.js";

vi.mock("../../cli/commands/teleport.js", () => ({ teleportCommand: vi.fn() }));

vi.mock("../../cli/tmux-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/tmux-utils.js")>()),
  tmuxExec: vi.fn(() => "4100:1795000000 %50\n"),
}));

const SENDER = { channel: "telegram" as const, chatId: "123", senderId: "42" };
// The route of the chat sits in pane %7, in the project /work/project.
const ROUTE_PANE = "%7";
const SERVER = "4100:1795000000";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chat-commands-"));
  path = join(dir, "chat-tasks.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fakeDeps(options: { worktreeFor?: (name: string) => string | undefined } = {}) {
  const launched: Array<{ name: string; worktree: boolean; cwd: string }> = [];
  const interrupted: string[] = [];
  const decided: Array<{ runId: string; decision: string }> = [];
  const discarded: string[] = [];
  const approvals = new Map<string, { runsRoot: string; runId: string; activationId: string }>([
    ["%41", { runsRoot: "/runs", runId: "run-a", activationId: "act-a" }],
    ["%42", { runsRoot: "/runs", runId: "run-b", activationId: "act-b" }],
  ]);
  let nextPane = 41;
  const deps: SessionCommandDeps = {
    storePath: path,
    projectDir: (paneId) => (paneId === ROUTE_PANE ? "/work/project" : "/wrong/directory"),
    launch: async (request) => {
      launched.push(request);
      const paneId = `%${nextPane++}`;
      return { paneId, server: SERVER, worktree: request.worktree ? options.worktreeFor?.(request.name) : undefined };
    },
    taskPane: () => "live",
    interrupt: async (paneId) => {
      interrupted.push(paneId);
      return true;
    },
    pendingApproval: (paneId) => approvals.get(paneId) ?? null,
    decide: (ref, decision) => {
      decided.push({ runId: ref.runId, decision });
      return decision === "approve" ? "approved" : "denied";
    },
    discardPane: (paneId) => {
      discarded.push(paneId);
    },
  };
  return { deps, launched, interrupted, decided, discarded };
}

function run(text: string, deps: SessionCommandDeps): Promise<string> {
  const command = parseSessionCommand(text);
  if (command === null) throw new Error(`not a command: ${text}`);
  return runSessionCommand(command, SENDER, ROUTE_PANE, deps);
}

describe("parseSessionCommand", () => {
  it("reads the session commands and their arguments", () => {
    expect(parseSessionCommand("/sessions")).toEqual({ kind: "sessions" });
    expect(parseSessionCommand("/session new fix-login")).toEqual({ kind: "new", name: "fix-login", worktree: false });
    expect(parseSessionCommand("/session new fix-login --worktree")).toEqual({
      kind: "new",
      name: "fix-login",
      worktree: true,
    });
    expect(parseSessionCommand("/session use a")).toEqual({ kind: "use", name: "a" });
    expect(parseSessionCommand("/session close")).toEqual({ kind: "close" });
    expect(parseSessionCommand("/session close b")).toEqual({ kind: "close", name: "b" });
    expect(parseSessionCommand("/session current")).toEqual({ kind: "current" });
    expect(parseSessionCommand("/session cancel")).toEqual({ kind: "cancel" });
  });

  it("reads approve and deny with an optional task name", () => {
    expect(parseSessionCommand("/approve")).toEqual({ kind: "decide", decision: "approve" });
    expect(parseSessionCommand("/approve b")).toEqual({ kind: "decide", decision: "approve", name: "b" });
    expect(parseSessionCommand("/deny")).toEqual({ kind: "decide", decision: "deny" });
  });

  it("returns null for ordinary text and for other commands", () => {
    expect(parseSessionCommand("hello")).toBeNull();
    expect(parseSessionCommand("/stop")).toBeNull();
    expect(parseSessionCommand("please /session use a")).toBeNull();
  });

  it("returns usage for a malformed session command, including a name that is not a plain id", () => {
    expect(parseSessionCommand("/session")).toEqual({ kind: "usage" });
    expect(parseSessionCommand("/session new")).toEqual({ kind: "usage" });
    expect(parseSessionCommand("/session new bad name!")).toEqual({ kind: "usage" });
    expect(parseSessionCommand("/session use")).toEqual({ kind: "usage" });
    expect(parseSessionCommand("/session nope")).toEqual({ kind: "usage" });
  });

  it("parses a session command that Telegram sends with the bot name in a group", () => {
    expect(parseSessionCommand("/sessions@my_bot")).toEqual({ kind: "sessions" });
    expect(parseSessionCommand("/session@my_bot new fix-login")).toEqual({ kind: "new", name: "fix-login", worktree: false });
    expect(parseSessionCommand("/approve@my_bot")).toEqual(expect.objectContaining({ kind: "decide", decision: "approve" }));
  });
});

describe("runSessionCommand", () => {
  it("creates tasks in the directory of the route pane, the newest becomes the selected one, and use changes the selection", async () => {
    const { deps, launched } = fakeDeps();

    const reply = await run("/session new a", deps);
    expect(reply).toContain("/work/project");
    await run("/session new b", deps);
    expect(launched).toEqual([
      { name: "a", worktree: false, cwd: "/work/project" },
      { name: "b", worktree: false, cwd: "/work/project" },
    ]);
    expect(selectedChatTask(readChatTasks(path).records[0])?.name).toBe("b");

    const used = await run("/session use a", deps);
    expect(used).toContain("a");
    expect(selectedChatTask(readChatTasks(path).records[0])?.name).toBe("a");
  });

  it("stores the tmux server identity and the worktree the launcher reports for a task created with --worktree", async () => {
    const { deps } = fakeDeps({ worktreeFor: (name) => `/wt/${name}` });

    await run("/session new fix-login --worktree", deps);

    expect(readChatTasks(path).records[0].tasks[0]).toEqual(
      expect.objectContaining({ name: "fix-login", server: SERVER, worktree: "/wt/fix-login", state: "active" }),
    );
  });

  it("refuses a worktree task named only with digits, which teleport would read as a PR number, and launches nothing", async () => {
    const { deps, launched } = fakeDeps();

    const reply = await run("/session new 42 --worktree", deps);

    expect(reply).toContain("only digits");
    expect(launched).toEqual([]);
  });

  it("accepts a digit name for a task without a worktree", async () => {
    const { deps, launched } = fakeDeps();

    expect(await run("/session new 42", deps)).toContain("Started task 42");
    expect(launched).toEqual([{ name: "42", worktree: false, cwd: "/work/project" }]);
  });

  it("refuses a ninth task with limit-8 and does not launch it", async () => {
    const { deps, launched } = fakeDeps();
    for (let i = 1; i <= 8; i++) await run(`/session new t${i}`, deps);

    const reply = await run("/session new t9", deps);

    expect(reply).toContain("limit-8");
    expect(launched).toHaveLength(8);
  });

  it("refuses a second active task with the same name without launching it", async () => {
    const { deps, launched } = fakeDeps();
    await run("/session new a", deps);

    const reply = await run("/session new a", deps);

    expect(reply).toContain("name-taken");
    expect(launched).toHaveLength(1);
  });

  it("answers an unknown task name and leaves the selection as it was", async () => {
    const { deps } = fakeDeps();
    await run("/session new a", deps);

    const reply = await run("/session use zz", deps);

    expect(reply).toContain("no-such-task");
    expect(selectedChatTask(readChatTasks(path).records[0])?.name).toBe("a");
  });

  it("cancel sends the interrupt to the selected task and refuses when nothing is selected", async () => {
    const { deps, interrupted } = fakeDeps();
    expect(await run("/session cancel", deps)).toContain("no-task");
    expect(interrupted).toEqual([]);

    await run("/session new a", deps);
    await run("/session cancel", deps);
    expect(interrupted).toEqual(["%41"]);
  });

  it("cancel refuses a task whose pane is gone: the task is closed and nothing is sent", async () => {
    const { deps, interrupted } = fakeDeps();
    await run("/session new a", deps);
    deps.taskPane = () => "gone";

    const reply = await run("/session cancel", deps);

    expect(reply).toContain("has ended");
    expect(reply).toContain("/session new a");
    expect(interrupted).toEqual([]);
    expect(activeTasks(readChatTasks(path).records[0])).toHaveLength(0);
  });

  it("cancel says the task could not be checked when tmux cannot be read, and keeps the task", async () => {
    const { deps, interrupted } = fakeDeps();
    await run("/session new a", deps);
    deps.taskPane = () => "unknown";

    const reply = await run("/session cancel", deps);

    expect(reply).toContain("Could not check task a");
    expect(interrupted).toEqual([]);
    expect(activeTasks(readChatTasks(path).records[0])).toHaveLength(1);
  });

  it("close takes the selected task out of the active list and keeps its record closed", async () => {
    const { deps } = fakeDeps();
    await run("/session new a", deps);

    await run("/session close", deps);

    const record = readChatTasks(path).records[0];
    expect(activeTasks(record)).toHaveLength(0);
    expect(record.tasks[0]).toEqual(expect.objectContaining({ name: "a", state: "closed" }));
    expect(record.selected).toBeUndefined();
  });

  it("close says the pane keeps running and promises no resume", async () => {
    const { deps } = fakeDeps();
    await run("/session new a", deps);

    const reply = await run("/session close", deps);

    expect(reply).toContain("keeps running");
    expect(reply).not.toContain("resum");
  });

  it("a task whose store update fails leaves no pane running: the new window is discarded", async () => {
    const { deps, discarded } = fakeDeps();
    deps.launch = async () => {
      // Another writer takes the name between the check and the store update.
      updateChatTasks(SENDER, (record) => {
        addChatTask(record, { name: "a", paneId: "%99", server: SERVER, state: "active" });
      }, path);
      return { paneId: "%98", server: SERVER };
    };

    const reply = await run("/session new a", deps);

    expect(reply).toContain("already active");
    expect(discarded).toEqual(["%98"]);
  });

  it("sessions lists the active tasks and marks the selected one", async () => {
    const { deps } = fakeDeps();
    await run("/session new a", deps);
    await run("/session new b", deps);
    await run("/session use a", deps);

    const reply = await run("/sessions", deps);

    expect(reply).toContain("* a");
    expect(reply).toContain("  b");
  });

  it("approve on its own decides the pending approval of the selected task only", async () => {
    const { deps, decided } = fakeDeps();
    await run("/session new a", deps);
    await run("/session new b", deps);
    await run("/session use a", deps);

    await run("/approve", deps);

    expect(decided).toEqual([{ runId: "run-a", decision: "approve" }]);
  });

  it("approve with an explicit inactive task name decides that task's approval", async () => {
    const { deps, decided } = fakeDeps();
    await run("/session new a", deps);
    await run("/session new b", deps);
    await run("/session use a", deps);

    await run("/approve b", deps);

    expect(decided).toEqual([{ runId: "run-b", decision: "approve" }]);
  });

  it("deny decides the selected task's approval as a denial", async () => {
    const { deps, decided } = fakeDeps();
    await run("/session new a", deps);

    const reply = await run("/deny", deps);

    expect(decided).toEqual([{ runId: "run-a", decision: "deny" }]);
    expect(reply).toContain("denied");
  });

  it("approve refuses a task whose pane is gone and records no decision", async () => {
    const { deps, decided } = fakeDeps();
    await run("/session new a", deps);
    deps.taskPane = () => "gone";

    const reply = await run("/approve", deps);

    expect(reply).toContain("has ended");
    expect(decided).toEqual([]);
  });

  it("reports when the task has no pending approval, and when nothing is selected", async () => {
    const { deps, decided } = fakeDeps();
    await run("/session new c", deps);
    deps.pendingApproval = () => null;

    expect(await run("/approve", deps)).toContain("no pending approval");
    expect(decided).toEqual([]);
    expect(await run("/approve zz", deps)).toContain("no-such-task");
  });
});

describe("launchChatTask", () => {
  it("makes the worktree in the route's repository and opens the window in it, identified by pid, start time and pane", async () => {
    vi.mocked(teleportCommand).mockResolvedValueOnce({ success: true, worktreePath: "/wt/fix" });

    const started = await launchChatTask({ name: "fix", worktree: true, cwd: "/work/project" });

    expect(teleportCommand).toHaveBeenCalledWith("fix", { worktree: true, json: true, cwd: "/work/project" });
    expect(tmuxExec).toHaveBeenCalledWith(
      expect.arrayContaining(["new-window", "-c", "/wt/fix", "omc launch"]),
      expect.anything(),
    );
    expect(started).toEqual({ paneId: "%50", server: SERVER, worktree: "/wt/fix" });
  });

  it("opens no window when teleport cannot make the worktree", async () => {
    vi.mocked(teleportCommand).mockResolvedValueOnce({ success: false, error: "Worktree already exists" });
    vi.mocked(tmuxExec).mockClear();

    await expect(launchChatTask({ name: "fix", worktree: true, cwd: "/work/project" })).rejects.toThrow(
      "Worktree already exists",
    );
    expect(tmuxExec).not.toHaveBeenCalled();
  });
});
