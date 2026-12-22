import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import * as L from "../../../../scripts/lib/jev-task-list.mjs";
import { processHook } from "../../bridge.js";
import {
  flushPendingWrites,
  getRunningAgents,
  handleSubagentStop,
  processSubagentStart,
  readTrackingState,
  type SubagentStopInput,
} from "../index.js";

const LIST_TOOL = "mcp__plugin_oh-my-claudecode_t__task_list";
const ENV_NAMES = [
  "HOME",
  "USERPROFILE",
  "OMC_STATE_DIR",
  "CLAUDE_CONFIG_DIR",
  "OMC_TASK_LIST",
  "OMC_TASK_LIST_STOP",
  "OMC_TASK_LIST_LOG_DIR",
  "OMC_SKIP_HOOKS",
] as const;
const OPEN_LIST = [
  { content: "Alpha", status: "completed" },
  { content: "Beta", status: "pending" },
];

describe("task-list reminder at SubagentStop", () => {
  let testDir: string;
  let sessionId: string;
  let counter = 0;
  const previousEnv: Partial<Record<(typeof ENV_NAMES)[number], string | undefined>> = {};

  beforeEach(() => {
    testDir = mkdtempSync(join(homedir(), "subagent-task-list-stop-"));
    for (const name of ENV_NAMES) previousEnv[name] = process.env[name];
    process.env.HOME = testDir;
    process.env.USERPROFILE = testDir;
    delete process.env.OMC_STATE_DIR;
    delete process.env.OMC_SKIP_HOOKS;
    process.env.CLAUDE_CONFIG_DIR = join(testDir, "config");
    process.env.OMC_TASK_LIST = "1";
    process.env.OMC_TASK_LIST_STOP = "1";
    process.env.OMC_TASK_LIST_LOG_DIR = join(testDir, "task-lists");
    mkdirSync(join(testDir, ".omc", "state"), { recursive: true });
    sessionId = `sess-task-list-stop-${++counter}`;
  });

  afterEach(() => {
    flushPendingWrites();
    rmSync(testDir, { recursive: true, force: true });
    for (const name of ENV_NAMES) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
  });

  function saveList(agentId: string | undefined, items: Array<{ content: string; status: string }>) {
    L.recordListCall(
      {
        session_id: sessionId,
        tool_name: LIST_TOOL,
        tool_input: { items },
        ...(agentId ? { agent_id: agentId } : {}),
      },
      { OMC_TASK_LIST: "1", OMC_TASK_LIST_LOG_DIR: join(testDir, "task-lists") },
    );
  }

  function startAgent(agentId = "a1") {
    processSubagentStart({
      session_id: sessionId,
      transcript_path: join(testDir, "transcript.jsonl"),
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: agentId,
      agent_type: "oh-my-claudecode:executor",
      prompt: "work",
    });
    flushPendingWrites();
  }

  async function stopAgent(extra: Partial<SubagentStopInput> = {}) {
    const output = await handleSubagentStop({
      session_id: sessionId,
      transcript_path: join(testDir, "transcript.jsonl"),
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStop",
      agent_id: "a1",
      agent_type: "oh-my-claudecode:executor",
      ...extra,
    });
    flushPendingWrites();
    return output;
  }

  const trackedAgent = (agentId = "a1") =>
    readTrackingState(testDir, sessionId).agents.find((agent) => agent.agent_id === agentId);
  const totalCompleted = () => readTrackingState(testDir, sessionId).total_completed;

  it("blocks the first Stop of an agent whose own list has an open task, and the agent stays running", async () => {
    saveList("a1", OPEN_LIST);
    startAgent();
    const before = totalCompleted();

    const output = await stopAgent({ stop_hook_active: false });

    expect(output.continue).toBe(true);
    expect(output.decision).toBe("block");
    expect(output.reason).toContain("1 open task on your list.");
    expect(output.reason).toContain("Beta");
    expect(output.reason).toContain("repeat your full final report");
    expect(getRunningAgents(testDir, sessionId).map((agent) => agent.agent_id)).toContain("a1");
    expect(totalCompleted()).toBe(before);
  });

  it("releases the Stop that follows a block when the host sets stop_hook_active, and completes the agent once", async () => {
    saveList("a1", OPEN_LIST);
    startAgent();
    await stopAgent({ stop_hook_active: false });
    const before = totalCompleted();

    const output = await stopAgent({ stop_hook_active: true });

    expect(output.continue).toBe(true);
    expect(output).not.toHaveProperty("decision");
    expect(trackedAgent()?.status).toBe("completed");
    expect(totalCompleted()).toBe(before + 1);
  });

  it("releases the second Stop without stop_hook_active too: one block per agent", async () => {
    saveList("a1", OPEN_LIST);
    startAgent();
    await stopAgent({ stop_hook_active: false });
    const before = totalCompleted();

    const output = await stopAgent({ stop_hook_active: undefined });

    expect(output.continue).toBe(true);
    expect(output).not.toHaveProperty("decision");
    expect(trackedAgent()?.status).toBe("completed");
    expect(totalCompleted()).toBe(before + 1);
  });

  it("does not block an abnormal termination, and the agent is recorded as failed", async () => {
    saveList("a1", OPEN_LIST);
    startAgent();

    const output = await stopAgent({ success: false, stop_hook_active: false });

    expect(output).not.toHaveProperty("decision");
    expect(trackedAgent()?.status).toBe("failed");
  });

  it("does nothing without OMC_TASK_LIST_STOP: the output is the one of the tracker", async () => {
    delete process.env.OMC_TASK_LIST_STOP;
    saveList("a1", OPEN_LIST);
    startAgent();
    const before = totalCompleted();

    const output = await stopAgent({ stop_hook_active: false });

    expect(output).toEqual({ continue: true, suppressOutput: true });
    expect(trackedAgent()?.status).toBe("completed");
    expect(totalCompleted()).toBe(before + 1);
  });

  it("does nothing without OMC_TASK_LIST, even with OMC_TASK_LIST_STOP set", async () => {
    delete process.env.OMC_TASK_LIST;
    saveList("a1", OPEN_LIST);
    startAgent();

    const output = await stopAgent({ stop_hook_active: false });

    expect(output).toEqual({ continue: true, suppressOutput: true });
    expect(trackedAgent()?.status).toBe("completed");
  });

  it("does nothing when the task-list kill switch names the subagent Stop", async () => {
    process.env.OMC_SKIP_HOOKS = "subagent-stop";
    saveList("a1", OPEN_LIST);
    startAgent();

    const output = await stopAgent({ stop_hook_active: false });

    expect(output).not.toHaveProperty("decision");
  });

  it("does not block a Stop without agent_id, even when the main list has an open task", async () => {
    saveList(undefined, [{ content: "Main work", status: "pending" }]);
    startAgent();
    const before = totalCompleted();

    const output = await stopAgent({ agent_id: undefined, stop_hook_active: false });

    expect(output).toEqual({ continue: true, suppressOutput: true });
    expect(totalCompleted()).toBe(before);
  });

  it("does not block when every task of the agent's list is done", async () => {
    saveList("a1", [
      { content: "Alpha", status: "completed" },
      { content: "Beta", status: "completed" },
    ]);
    startAgent();

    const output = await stopAgent({ stop_hook_active: false });

    expect(output).not.toHaveProperty("decision");
    expect(trackedAgent()?.status).toBe("completed");
  });

  it("names at most ten open tasks and counts the rest", async () => {
    saveList(
      "a1",
      Array.from({ length: 12 }, (_, i) => ({ content: `Item ${i + 1}`, status: "pending" })),
    );
    startAgent();

    const output = await stopAgent({ stop_hook_active: false });

    expect(output.reason).toContain("12 open tasks on your list.");
    expect(output.reason).toContain("10. Item 10");
    expect(output.reason).not.toContain("11. Item 11");
    expect(output.reason).toContain("+2 more");
  });

  it("reaches the same block and release through the hook bridge, which passes stop_hook_active on", async () => {
    saveList("a1", OPEN_LIST);
    startAgent();
    const bridgeStop = (extra: Record<string, unknown>) =>
      processHook("subagent-stop", {
        sessionId,
        directory: testDir,
        transcript_path: join(testDir, "transcript.jsonl"),
        permission_mode: "default",
        agent_id: "a1",
        agent_type: "oh-my-claudecode:executor",
        ...extra,
      } as unknown as Parameters<typeof processHook>[1]);

    const first = await bridgeStop({ stop_hook_active: false });
    flushPendingWrites();
    const second = await bridgeStop({ stop_hook_active: true });
    flushPendingWrites();

    expect(first.decision).toBe("block");
    expect(first.reason).toContain("Beta");
    expect(second).not.toHaveProperty("decision");
    expect(trackedAgent()?.status).toBe("completed");
  });
});
