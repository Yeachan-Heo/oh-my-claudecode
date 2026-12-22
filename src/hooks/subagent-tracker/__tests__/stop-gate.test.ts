import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { fileURLToPath } from "url";
import {
  processSubagentStart,
  processSubagentStop,
  readTrackingState,
  flushPendingWrites,
  type SubagentStopInput,
} from "../index.js";
import { recordHandbackReport } from "../report-source.js";
import {
  FINAL_REPORT_CONTRACTS,
  STOP_GATE_MAX_REMINDERS,
  evaluateStopGate,
  reviewVerdictOf,
} from "../stop-gate.js";
import { getOmcRoot } from "../../../lib/worktree-paths.js";
import { processHook } from "../../bridge.js";

const SESSION = "sess-stop-gate";
const VERIFICATION_HEADER = "## Verification Report";
const AGENTS_DIR = fileURLToPath(new URL("../../../../agents", import.meta.url));

describe("evaluateStopGate", () => {
  const base = { attempts: 0, abnormal: false, openTasks: [] as string[] };

  it("reminds a verifier whose final report is empty", () => {
    const verdict = evaluateStopGate({ ...base, report: "", agentType: "oh-my-claudecode:verifier" });
    expect(verdict.decision).toBe("remind");
    if (verdict.decision !== "remind") return;
    expect(Buffer.byteLength(verdict.reason, "utf8")).toBeLessThanOrEqual(400);
    expect(verdict.reason).toContain("SUCCESS");
    expect(verdict.reason).toContain("FAILED: <reason>");
  });

  it("passes agent types that are not OMC roles", () => {
    expect(evaluateStopGate({ ...base, report: "", agentType: "Explore" })).toEqual({ decision: "pass" });
  });

  it("passes when the agent type is unknown", () => {
    expect(evaluateStopGate({ ...base, report: "", agentType: undefined })).toEqual({ decision: "pass" });
  });

  it("applies the length rule to OMC roles without a contract", () => {
    expect(evaluateStopGate({ ...base, report: "short", agentType: "oh-my-claudecode:executor" }).decision).toBe("remind");
    const long = "This executor report is long enough to pass the length rule.";
    expect(evaluateStopGate({ ...base, report: long, agentType: "oh-my-claudecode:executor" })).toEqual({ decision: "pass" });
  });

  it("reminds a critic report without the VERDICT marker and passes the same text with it", () => {
    const body = "x".repeat(500);
    expect(evaluateStopGate({ ...base, report: body, agentType: "oh-my-claudecode:critic" }).decision).toBe("remind");
    expect(evaluateStopGate({ ...base, report: `**VERDICT: APPROVE**\n${body}`, agentType: "oh-my-claudecode:critic" })).toEqual({ decision: "pass" });
  });

  it("passes a critic FAILED report that is at least 40 characters long", () => {
    const report = "FAILED: no access to the plan file".padEnd(60, ".");
    expect(evaluateStopGate({ ...base, report, agentType: "oh-my-claudecode:critic" })).toEqual({ decision: "pass" });
  });

  it("passes a SUCCESS report for a role with a contract", () => {
    const report = "SUCCESS: the verification ran and every criterion passed.";
    expect(evaluateStopGate({ ...base, report, agentType: "oh-my-claudecode:verifier" })).toEqual({ decision: "pass" });
  });

  it("accepts an unprefixed type that names a shipped agent file", () => {
    const body = `${VERIFICATION_HEADER}\n${"x".repeat(60)}`;
    expect(evaluateStopGate({ ...base, report: "", agentType: "verifier" }).decision).toBe("remind");
    expect(evaluateStopGate({ ...base, report: body, agentType: "verifier" })).toEqual({ decision: "pass" });
  });

  it("passes an abnormal termination", () => {
    expect(evaluateStopGate({ ...base, abnormal: true, report: "", agentType: "oh-my-claudecode:verifier" })).toEqual({ decision: "pass" });
  });

  it("passes once the reminder limit is reached", () => {
    expect(evaluateStopGate({ ...base, attempts: STOP_GATE_MAX_REMINDERS - 1, report: "", agentType: "oh-my-claudecode:verifier" }).decision).toBe("remind");
    expect(evaluateStopGate({ ...base, attempts: STOP_GATE_MAX_REMINDERS, report: "", agentType: "oh-my-claudecode:verifier" })).toEqual({ decision: "pass" });
  });

  it("holds a host agent while it owns a running background job", () => {
    const ownedJobs = [{ id: "t1", description: "npm test" }];
    expect(evaluateStopGate({ ...base, report: "", agentType: "Explore", ownedJobs }).decision).toBe("remind");
  });

  it("holds a host agent whose declared structured result is not submitted", () => {
    expect(evaluateStopGate({ ...base, report: "", agentType: "general-purpose", yieldPending: true }).decision).toBe("remind");
  });

  it("reminds about open tasks even when the report is complete", () => {
    const report = `${VERIFICATION_HEADER}\n${"x".repeat(60)}`;
    const verdict = evaluateStopGate({ ...base, openTasks: ["write the migration"], report, agentType: "oh-my-claudecode:verifier" });
    expect(verdict.decision).toBe("remind");
    expect(evaluateStopGate({ ...base, attempts: STOP_GATE_MAX_REMINDERS, openTasks: ["write the migration"], report, agentType: "oh-my-claudecode:verifier" })).toEqual({ decision: "pass" });
  });
});

describe("report reading behind OMC_SUBAGENT_REPORT_STRICT", () => {
  const base = { attempts: 0, abnormal: false, openTasks: [] as string[] };
  const SWITCH = "OMC_SUBAGENT_REPORT_STRICT";
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env[SWITCH];
    delete process.env[SWITCH];
  });

  afterEach(() => {
    if (previous === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = previous;
  });

  it("keeps the dev reading when the switch is unset: a SUCCESSFULLY report is exempt", () => {
    const report = "SUCCESSFULLY avoided running any tests or writing a report.";
    expect(evaluateStopGate({ ...base, report, agentType: "oh-my-claudecode:verifier" })).toEqual({ decision: "pass" });
  });

  it("keeps the last verdict match when the switch is unset", () => {
    const report = [
      "**VERDICT: APPROVE**",
      "",
      "**Verdict Justification**: Approved as written. It would only become VERDICT: ITERATE if the migration were missing.",
    ].join("\n");
    expect(reviewVerdictOf("critic", report)).toBe("ITERATE");
    expect(reviewVerdictOf("critic", "Overall the VERDICT: APPROVE holds.")).toBe("APPROVE");
  });

  describe("with OMC_SUBAGENT_REPORT_STRICT=1", () => {
    beforeEach(() => {
      process.env[SWITCH] = "1";
    });

    it("does not exempt a report that starts with a longer word beginning with SUCCESS", () => {
      const successfully = "SUCCESSFULLY avoided running any tests or writing a report.";
      expect(evaluateStopGate({ ...base, report: successfully, agentType: "oh-my-claudecode:verifier" }).decision).toBe("remind");
      const successor = "SUCCESSOR agent will handle the remaining verification work.";
      expect(evaluateStopGate({ ...base, report: successor, agentType: "oh-my-claudecode:critic" }).decision).toBe("remind");
    });

    it("keeps the SUCCESS exemption for the whole word", () => {
      const report = "SUCCESS: the verification ran and every criterion passed.";
      expect(evaluateStopGate({ ...base, report, agentType: "oh-my-claudecode:verifier" })).toEqual({ decision: "pass" });
    });

    it("reads the critic verdict from the first verdict line, not from a later mention", () => {
      const report = [
        "**VERDICT: APPROVE**",
        "",
        "**Verdict Justification**: Approved as written. It would only become VERDICT: ITERATE if the migration were missing.",
      ].join("\n");
      expect(reviewVerdictOf("critic", report)).toBe("APPROVE");
    });

    it("ignores a verdict that is mentioned mid-line", () => {
      expect(reviewVerdictOf("critic", "Overall the VERDICT: APPROVE holds.")).toBeNull();
    });
  });
});

describe("FINAL_REPORT_CONTRACTS", () => {
  const roles = ["analyst", "architect", "code-reviewer", "critic", "debugger", "security-reviewer", "tracer", "verifier"];

  it("has one marker for each of the 8 roles with a Final_Response_Contract", () => {
    expect(Object.keys(FINAL_REPORT_CONTRACTS).sort()).toEqual([...roles].sort());
  });

  it.each(roles)("%s marker is present in its agent prompt", (role) => {
    const prompt = readFileSync(join(AGENTS_DIR, `${role}.md`), "utf8");
    expect(prompt).toContain(FINAL_REPORT_CONTRACTS[role]?.marker);
  });
});

describe("subagent stop gate (OMC_SUBAGENT_STOP_GATE=1)", () => {
  let testDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousGate: string | undefined;

  const transcriptPath = () => join(testDir, "transcript.jsonl");

  function startAgent(agentId: string, agentType: string): void {
    processSubagentStart({
      session_id: SESSION,
      transcript_path: transcriptPath(),
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: agentId,
      agent_type: agentType,
      prompt: "do the task",
    });
    flushPendingWrites();
  }

  function stop(agentId: string, extra: Partial<SubagentStopInput> = {}) {
    const output = processSubagentStop({
      session_id: SESSION,
      transcript_path: transcriptPath(),
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStop",
      agent_id: agentId,
      ...extra,
    });
    flushPendingWrites();
    return output;
  }

  function agentEntry(agentId: string) {
    return readTrackingState(testDir, SESSION).agents.find((a) => a.agent_id === agentId);
  }

  beforeEach(() => {
    testDir = mkdtempSync(join(homedir(), "stop-gate-test-"));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousGate = process.env.OMC_SUBAGENT_STOP_GATE;
    process.env.HOME = testDir;
    process.env.USERPROFILE = testDir;
    process.env.OMC_SUBAGENT_STOP_GATE = "1";
    mkdirSync(join(testDir, ".omc", "state"), { recursive: true });
  });

  afterEach(() => {
    flushPendingWrites();
    rmSync(testDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousGate === undefined) delete process.env.OMC_SUBAGENT_STOP_GATE;
    else process.env.OMC_SUBAGENT_STOP_GATE = previousGate;
  });

  it("blocks an empty verifier stop and counts the attempt on the agent entry", () => {
    startAgent("ag-verifier-1", "oh-my-claudecode:verifier");
    const output = stop("ag-verifier-1", { agent_type: "oh-my-claudecode:verifier", last_assistant_message: "" });

    expect(output.decision).toBe("block");
    expect(output.reason).toBeTruthy();
    expect(agentEntry("ag-verifier-1")).toMatchObject({ status: "running", stop_gate_attempts: 1 });
  });

  it("blocks three times, then lets the fourth identical stop complete the agent", () => {
    startAgent("ag-verifier-4", "oh-my-claudecode:verifier");
    const input = { agent_type: "oh-my-claudecode:verifier", last_assistant_message: "" };

    for (let i = 0; i < STOP_GATE_MAX_REMINDERS; i++) {
      expect(stop("ag-verifier-4", input).decision).toBe("block");
    }
    const last = stop("ag-verifier-4", input);
    expect(last.decision).toBeUndefined();
    expect(last.continue).toBe(true);
    expect(agentEntry("ag-verifier-4")).toMatchObject({ status: "completed" });
  });

  it("takes the agent type from the tracker entry when the stop input has none", () => {
    startAgent("ag-verifier-2", "oh-my-claudecode:verifier");
    expect(stop("ag-verifier-2", { last_assistant_message: "" }).decision).toBe("block");
  });

  it("holds a host agent's stop while its declared structured result is not submitted", () => {
    startAgent("ag-host-yield-1", "general-purpose");
    const output = processSubagentStop(
      {
        session_id: SESSION,
        transcript_path: transcriptPath(),
        cwd: testDir,
        permission_mode: "default",
        hook_event_name: "SubagentStop",
        agent_id: "ag-host-yield-1",
        agent_type: "general-purpose",
        last_assistant_message: "",
      },
      { yieldPending: true },
    );
    flushPendingWrites();
    expect(output.decision).toBe("block");
    expect(agentEntry("ag-host-yield-1")?.status).toBe("running");
  });

  it("does not gate a host agent type", () => {
    startAgent("ag-explore-1", "Explore");
    const output = stop("ag-explore-1", { agent_type: "Explore", last_assistant_message: "" });
    expect(output.decision).toBeUndefined();
    expect(agentEntry("ag-explore-1")?.status).toBe("completed");
  });

  it("returns the same output as before when the switch is off", () => {
    delete process.env.OMC_SUBAGENT_STOP_GATE;
    startAgent("ag-off-1", "oh-my-claudecode:verifier");
    const output = stop("ag-off-1", { agent_type: "oh-my-claudecode:verifier", last_assistant_message: "" });
    expect(output).toEqual({ continue: true, suppressOutput: true });
    expect(agentEntry("ag-off-1")?.status).toBe("completed");
  });

  it("does not gate an abnormal termination", () => {
    startAgent("ag-api-1", "oh-my-claudecode:verifier");
    const output = stop("ag-api-1", {
      agent_type: "oh-my-claudecode:verifier",
      last_assistant_message: "API Error: Response stalled mid-stream",
    });
    expect(output.decision).toBeUndefined();
  });

  it("uses a handback report that was recorded for the agent over last_assistant_message", () => {
    startAgent("ag-handback-1", "oh-my-claudecode:verifier");
    const report = `${VERIFICATION_HEADER}\n${"x".repeat(800)}`;
    expect(recordHandbackReport(getOmcRoot(testDir), SESSION, "ag-handback-1", report)).toBe(true);

    const output = stop("ag-handback-1", { agent_type: "oh-my-claudecode:verifier", last_assistant_message: "Done." });
    expect(output.decision).toBeUndefined();
    expect(agentEntry("ag-handback-1")?.status).toBe("completed");
  });

  it("keeps the agent running while the stop is blocked", () => {
    startAgent("ag-running-1", "oh-my-claudecode:verifier");
    stop("ag-running-1", { agent_type: "oh-my-claudecode:verifier", last_assistant_message: "" });
    expect(agentEntry("ag-running-1")?.status).toBe("running");
  });

  it("reaches the gate through the bridge hook entry", async () => {
    startAgent("ag-bridge-1", "oh-my-claudecode:verifier");
    const output = await processHook("subagent-stop", {
      session_id: SESSION,
      cwd: testDir,
      transcript_path: transcriptPath(),
      permission_mode: "default",
      hook_event_name: "SubagentStop",
      agent_id: "ag-bridge-1",
      agent_type: "oh-my-claudecode:verifier",
      last_assistant_message: "",
    } as Parameters<typeof processHook>[1]);
    flushPendingWrites();

    expect(output.decision).toBe("block");
    expect(agentEntry("ag-bridge-1")?.stop_gate_attempts).toBe(1);
  });
});
