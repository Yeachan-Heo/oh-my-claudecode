import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import {
  clearTrackingState,
  flushPendingWrites,
  getAgentPerformance,
  getStateFilePath,
  mergeTrackerStates,
  processSubagentStart,
  processSubagentStop,
  readDiskState,
  type SubagentInfo,
  type SubagentTrackingState,
} from "../index.js";

const EXECUTOR = "oh-my-claudecode:executor";

function makeAgent(overrides: Partial<SubagentInfo> & { agent_id: string }): SubagentInfo {
  return {
    agent_type: EXECUTOR,
    started_at: "2026-01-01T00:00:00.000Z",
    parent_mode: "none",
    status: "running",
    ...overrides,
  };
}

function makeState(agents: SubagentInfo[]): SubagentTrackingState {
  return {
    agents,
    total_spawned: agents.length,
    total_completed: agents.filter((a) => a.status === "completed").length,
    total_failed: agents.filter((a) => a.status === "failed").length,
    last_updated: new Date().toISOString(),
  };
}

describe("subagent-tracker lifecycle review fixes", () => {
  let testDir: string;
  const previousStateDir = process.env.OMC_STATE_DIR;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    testDir = mkdtempSync(join(homedir(), "subagent-review-fix-"));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = testDir;
    process.env.USERPROFILE = testDir;
    delete process.env.OMC_STATE_DIR;
    mkdirSync(join(testDir, ".omc", "state"), { recursive: true });
  });

  afterEach(() => {
    flushPendingWrites();
    rmSync(testDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
  });

  it("keeps the completed-agent cap on disk when a stop evicts the oldest entry", () => {
    const sessionId = "sess-evict";
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    const agents: SubagentInfo[] = [];
    for (let i = 1; i <= 100; i++) {
      agents.push(
        makeAgent({
          agent_id: `agent-${String(i).padStart(3, "0")}`,
          status: "completed",
          completed_at: new Date(base + i * 1000).toISOString(),
          duration_ms: 1000,
        }),
      );
    }
    agents.push(makeAgent({ agent_id: "agent-101" }));
    writeFileSync(getStateFilePath(testDir, sessionId), JSON.stringify(makeState(agents)));

    processSubagentStop({
      session_id: sessionId,
      transcript_path: "",
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStop",
      agent_id: "agent-101",
      agent_type: EXECUTOR,
    });

    const onDisk = readDiskState(testDir, sessionId).agents;
    expect(onDisk).toHaveLength(100);
    expect(onDisk.some((a) => a.agent_id === "agent-001")).toBe(false);
    expect(onDisk.find((a) => a.agent_id === "agent-101")?.status).toBe("completed");
  });

  it("marks a stop whose last message is an API error as failed", () => {
    const sessionId = "sess-abnormal";
    processSubagentStart({
      session_id: sessionId,
      transcript_path: "",
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: "agent-err",
      agent_type: EXECUTOR,
    });
    flushPendingWrites();

    processSubagentStop({
      session_id: sessionId,
      transcript_path: "",
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStop",
      agent_id: "agent-err",
      agent_type: EXECUTOR,
      last_assistant_message: "API Error: Response stalled mid-stream",
    });

    const state = readDiskState(testDir, sessionId);
    expect(state.agents.find((a) => a.agent_id === "agent-err")?.status).toBe("failed");
    expect(state.total_failed).toBe(1);
  });

  it("marks a stop whose final message has a failure envelope after the first line as failed", () => {
    const sessionId = "sess-envelope-late";
    processSubagentStart({
      session_id: sessionId,
      transcript_path: "",
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: "agent-envelope",
      agent_type: EXECUTOR,
    });
    flushPendingWrites();

    processSubagentStop({
      session_id: sessionId,
      transcript_path: "",
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStop",
      agent_id: "agent-envelope",
      agent_type: EXECUTOR,
      last_assistant_message: "Partial result follows.\n<status>failed</status>",
    });

    const state = readDiskState(testDir, sessionId);
    expect(state.agents.find((a) => a.agent_id === "agent-envelope")?.status).toBe("failed");
    expect(state.total_failed).toBe(1);
  });

  it("marks a stop whose final message quotes an API error mid-text as failed, as the dev reading does", () => {
    const sessionId = "sess-quoted-error";
    processSubagentStart({
      session_id: sessionId,
      transcript_path: "",
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: "agent-quote",
      agent_type: EXECUTOR,
    });
    flushPendingWrites();

    processSubagentStop({
      session_id: sessionId,
      transcript_path: "",
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStop",
      agent_id: "agent-quote",
      agent_type: EXECUTOR,
      last_assistant_message: "Done. The log had this line:\nAPI Error: Response stalled mid-stream\nso I retried the step.",
    });

    const state = readDiskState(testDir, sessionId);
    expect(state.agents.find((a) => a.agent_id === "agent-quote")?.status).toBe("failed");
    expect(state.total_failed).toBe(1);
  });

  it("does not bring back a cleared state from a pending debounced write", async () => {
    const sessionId = "sess-clear";
    processSubagentStart({
      session_id: sessionId,
      transcript_path: "",
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: "agent-clear",
      agent_type: EXECUTOR,
    });

    clearTrackingState(testDir, sessionId);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(existsSync(getStateFilePath(testDir, sessionId))).toBe(false);
  });

  it("keeps a completed entry over a running entry with the same timestamp", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const disk = makeState([
      makeAgent({ agent_id: "a1", status: "completed", completed_at: at, duration_ms: 0 }),
    ]);
    const pending = makeState([makeAgent({ agent_id: "a1", status: "running", started_at: at })]);

    const merged = mergeTrackerStates(disk, pending);

    expect(merged.agents.find((a) => a.agent_id === "a1")?.status).toBe("completed");
  });

  describe("getAgentPerformance", () => {
    it("averages a tool's duration over the entries that carry one", () => {
      writeFileSync(
        getStateFilePath(testDir),
        JSON.stringify(
          makeState([
            makeAgent({
              agent_id: "a1",
              tool_usage: [
                { tool_name: "Bash", timestamp: "2026-01-01T00:00:00.000Z" },
                { tool_name: "Bash", timestamp: "2026-01-01T00:00:01.000Z", duration_ms: 1000, success: true },
              ],
            }),
          ]),
        ),
      );

      const perf = getAgentPerformance(testDir, "a1");

      expect(perf?.tool_timings.Bash).toMatchObject({ count: 2, total_ms: 1000, avg_ms: 1000 });
    });

    it("names a bottleneck only for a tool with two timed calls", () => {
      writeFileSync(
        getStateFilePath(testDir),
        JSON.stringify(
          makeState([
            makeAgent({
              agent_id: "a1",
              // One call recorded as an untimed Pre entry plus a timed Post entry.
              tool_usage: [
                { tool_name: "Bash", timestamp: "2026-01-01T00:00:00.000Z" },
                { tool_name: "Bash", timestamp: "2026-01-01T00:00:08.000Z", duration_ms: 8000, success: true },
              ],
            }),
            makeAgent({
              agent_id: "a2",
              tool_usage: [
                { tool_name: "Bash", timestamp: "2026-01-01T00:00:00.000Z", duration_ms: 3000, success: true },
                { tool_name: "Bash", timestamp: "2026-01-01T00:00:03.000Z", duration_ms: 5000, success: true },
              ],
            }),
          ]),
        ),
      );

      expect(getAgentPerformance(testDir, "a1")?.bottleneck).toBeUndefined();
      expect(getAgentPerformance(testDir, "a2")?.bottleneck).toBe("Bash (4.0s avg)");
    });

    it("does not write a tool named constructor onto Object", () => {
      writeFileSync(
        getStateFilePath(testDir),
        JSON.stringify(
          makeState([
            makeAgent({
              agent_id: "a1",
              tool_usage: [
                { tool_name: "constructor", timestamp: "2026-01-01T00:00:00.000Z", duration_ms: 100 },
              ],
            }),
          ]),
        ),
      );
      const globalObject = Object as unknown as Record<string, unknown>;
      try {
        const perf = getAgentPerformance(testDir, "a1");

        expect(perf?.tool_timings.constructor).toMatchObject({ count: 1, total_ms: 100, avg_ms: 100 });
        expect(globalObject.total_ms).toBeUndefined();
      } finally {
        for (const key of ["count", "avg_ms", "max_ms", "total_ms", "failures"]) {
          delete globalObject[key];
        }
      }
    });
  });

  describe("parent mode of a started agent", () => {
    it("reads the session's own mode state", () => {
      const sessionId = "sess-A";
      const sessionDir = join(testDir, ".omc", "state", "sessions", sessionId);
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({ active: true, session_id: sessionId }));

      processSubagentStart({
        session_id: sessionId,
        transcript_path: "",
        cwd: testDir,
        permission_mode: "default",
        hook_event_name: "SubagentStart",
        agent_id: "agent-mode",
        agent_type: EXECUTOR,
      });
      flushPendingWrites();

      const agent = readDiskState(testDir, sessionId).agents.find((a) => a.agent_id === "agent-mode");
      expect(agent?.parent_mode).toBe("ralph");
    });

    it("ignores a legacy root mode state that names another session", () => {
      writeFileSync(
        join(testDir, ".omc", "state", "ralph-state.json"),
        JSON.stringify({ active: true, session_id: "sess-B" }),
      );

      processSubagentStart({
        session_id: "sess-A",
        transcript_path: "",
        cwd: testDir,
        permission_mode: "default",
        hook_event_name: "SubagentStart",
        agent_id: "agent-foreign",
        agent_type: EXECUTOR,
      });
      flushPendingWrites();

      const agent = readDiskState(testDir, "sess-A").agents.find((a) => a.agent_id === "agent-foreign");
      expect(agent?.parent_mode).toBe("none");
    });
  });
});
