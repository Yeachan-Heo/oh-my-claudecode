import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearTrackingState,
  processSubagentStart,
  processSubagentStop,
  flushPendingWrites,
  readTrackingState,
} from "../index.js";
import { reviewVerdictOf } from "../stop-gate.js";
import { readReviewRecords } from "../../../ultragoal/review-records.js";

const SESSION = "sess-review-records";
const ENV_KEYS = ["HOME", "USERPROFILE", "OMC_SUBAGENT_STOP_GATE", "OMC_STATE_DIR"] as const;
const ARCHITECT = "oh-my-claudecode:architect";
const REVIEWER = "oh-my-claudecode:code-reviewer";
const ARCHITECT_BLOCK = "## Summary\nThe change breaks the gate contract.\n\n## Analysis\nThe stop path skips the record.\n\narchitectStatus: BLOCK";
const REVIEW_REQUEST_CHANGES = [
  "## Code Review Summary",
  "The race is open; I cannot APPROVE until the lock covers the write.",
  "",
  "### Recommendation",
  "REQUEST CHANGES",
].join("\n");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

describe("reviewVerdictOf", () => {
  it("reads the last architectStatus line of the architect report", () => {
    expect(reviewVerdictOf("architect", "architectStatus: WATCH\nlater text\narchitectStatus: CLEAR")).toBe("CLEAR");
  });

  it("does not read a longer word as an architect verdict", () => {
    expect(reviewVerdictOf("architect", "architectStatus: BLOCKED")).toBeNull();
  });

  it("reads the VERDICT marker of the critic report", () => {
    expect(reviewVerdictOf("critic", "**VERDICT: REJECT**\nthe plan has gaps")).toBe("REJECT");
  });

  it("reads the first line under the last Recommendation heading of the code-reviewer report", () => {
    expect(reviewVerdictOf("code-reviewer", "### Recommendation\nREQUEST CHANGES\n### Recommendation\nAPPROVE")).toBe("APPROVE");
  });

  it("does not take the template line of the code-reviewer contract as a verdict", () => {
    expect(reviewVerdictOf("code-reviewer", "### Recommendation\nAPPROVE / REQUEST CHANGES / COMMENT")).toBeNull();
  });

  it("returns null for a role without a verdict rule or a report without the section", () => {
    expect(reviewVerdictOf("executor", "architectStatus: CLEAR")).toBeNull();
    expect(reviewVerdictOf("architect", "## Summary\nno status line")).toBeNull();
  });
});

describe("review records written by SubagentStop", () => {
  let root: string;
  let repo: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    root = mkdtempSync(join(tmpdir(), "omc-review-records-"));
    repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    git(repo, "config", "user.email", "owner@example.com");
    git(repo, "config", "user.name", "Owner");
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git(repo, "add", "a.ts");
    git(repo, "commit", "-q", "-m", "init");
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    delete process.env.OMC_STATE_DIR;
    delete process.env.OMC_SUBAGENT_STOP_GATE;
  });

  afterEach(() => {
    flushPendingWrites();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  function start(agentId: string, agentType: string) {
    return processSubagentStart({
      session_id: SESSION,
      transcript_path: "",
      cwd: repo,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: agentId,
      agent_type: agentType,
      prompt: "review the change",
    });
  }

  function stop(
    agentId: string,
    agentType: string,
    lastAssistantMessage: string,
    options?: { now?: () => number },
  ) {
    return processSubagentStop(
      {
        session_id: SESSION,
        transcript_path: "",
        cwd: repo,
        permission_mode: "default",
        hook_event_name: "SubagentStop",
        agent_id: agentId,
        agent_type: agentType,
        last_assistant_message: lastAssistantMessage,
      },
      options,
    );
  }

  it("writes an architect record with the BLOCK verdict bound to the tree at start and stop", () => {
    start("ag-arch", ARCHITECT);
    stop("ag-arch", ARCHITECT, ARCHITECT_BLOCK);

    const [record] = readReviewRecords(repo);
    expect(record).toMatchObject({
      session_id: SESSION,
      agent_id: "ag-arch",
      agent_type: ARCHITECT,
      verdict: "BLOCK",
      source: "last_assistant_message",
      valid: true,
      invalidReason: null,
      head: git(repo, "rev-parse", "HEAD"),
    });
    expect(record.dirtyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(record.startDirtyHash).toBe(record.dirtyHash);
  });

  it("takes the verdict of a code-reviewer from the Recommendation heading", () => {
    start("ag-review", REVIEWER);
    stop("ag-review", REVIEWER, REVIEW_REQUEST_CHANGES);

    const [record] = readReviewRecords(repo);
    expect(record?.verdict).toBe("REQUEST CHANGES");
  });

  it("records a null verdict, never approval, when the report has no verdict section", () => {
    start("ag-review", REVIEWER);
    stop("ag-review", REVIEWER, "## Code Review Summary\nLooks fine to me, nothing else to report here.");

    const [record] = readReviewRecords(repo);
    expect(record?.verdict).toBeNull();
  });

  it("marks the record invalid when the tree changes between start and stop", () => {
    start("ag-arch", ARCHITECT);
    writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
    stop("ag-arch", ARCHITECT, ARCHITECT_BLOCK);

    const [record] = readReviewRecords(repo);
    expect(record).toMatchObject({ valid: false, invalidReason: "tree_changed_during_review" });
  });

  it("marks the record no_binding and still completes the agent when the budget is spent before the stop binding", () => {
    start("ag-arch", ARCHITECT);
    let calls = 0;
    const clock = () => (calls++ === 0 ? 0 : 1e9);
    stop("ag-arch", ARCHITECT, ARCHITECT_BLOCK, { now: clock });

    const [record] = readReviewRecords(repo);
    expect(record).toMatchObject({ dirtyHash: null, valid: false, invalidReason: "no_binding" });
    const agent = readTrackingState(repo, SESSION).agents.find((a) => a.agent_id === "ag-arch");
    expect(agent?.status).toBe("completed");
  });

  it("keeps git tree bindings on the subagent repo when the state anchor is a parent workspace", () => {
    const workspace = mkdtempSync(join(saved.HOME ?? root, "omc-review-workspace-"));
    try {
      const nestedRepo = join(workspace, "repo");
      const cwd = join(nestedRepo, "src");
      mkdirSync(cwd, { recursive: true });
      writeFileSync(join(workspace, ".omc-workspace"), "{}");
      git(nestedRepo, "init", "-q");
      git(nestedRepo, "config", "user.email", "owner@example.com");
      git(nestedRepo, "config", "user.name", "Owner");
      writeFileSync(join(nestedRepo, "a.ts"), "export const a = 1;\n");
      git(nestedRepo, "add", "a.ts");
      git(nestedRepo, "commit", "-q", "-m", "init");

      processSubagentStart({
        session_id: SESSION,
        transcript_path: "",
        cwd,
        permission_mode: "default",
        hook_event_name: "SubagentStart",
        agent_id: "ag-workspace-binding",
        agent_type: ARCHITECT,
        prompt: "review the change",
      });
      flushPendingWrites();
      processSubagentStop({
        session_id: SESSION,
        transcript_path: "",
        cwd,
        permission_mode: "default",
        hook_event_name: "SubagentStop",
        agent_id: "ag-workspace-binding",
        agent_type: ARCHITECT,
        last_assistant_message: ARCHITECT_BLOCK,
      });

      const record = readReviewRecords(workspace).find((entry) => entry.agent_id === "ag-workspace-binding");
      expect(record).toMatchObject({
        valid: true,
        invalidReason: null,
        head: git(nestedRepo, "rev-parse", "HEAD"),
      });
      expect(record?.dirtyHash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("reads review records from the original git subdirectory after normalized writes", () => {
    const subdir = join(repo, "src");
    mkdirSync(subdir, { recursive: true });
    processSubagentStart({
      session_id: SESSION,
      transcript_path: "",
      cwd: subdir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: "ag-subdir-review",
      agent_type: ARCHITECT,
      prompt: "review the change",
    });
    flushPendingWrites();
    processSubagentStop({
      session_id: SESSION,
      transcript_path: "",
      cwd: subdir,
      permission_mode: "default",
      hook_event_name: "SubagentStop",
      agent_id: "ag-subdir-review",
      agent_type: ARCHITECT,
      last_assistant_message: ARCHITECT_BLOCK,
    });

    const record = readReviewRecords(subdir).find((entry) => entry.agent_id === "ag-subdir-review");
    expect(record).toMatchObject({ valid: true, invalidReason: null });
    expect(readReviewRecords(repo).some((entry) => entry.agent_id === "ag-subdir-review")).toBe(true);
  });

  it("reads legacy subdirectory tracking state when stopping a resumed reviewer", () => {
    const subdir = join(repo, "packages", "app");
    mkdirSync(subdir, { recursive: true });
    processSubagentStart({
      session_id: SESSION,
      transcript_path: "",
      cwd: subdir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: "ag-legacy-resume",
      agent_type: ARCHITECT,
      prompt: "review the change",
    });
    flushPendingWrites();
    const rootTracking = join(repo, ".omc", "state", "sessions", SESSION, "subagent-tracking-state.json");
    const legacyTracking = join(subdir, ".omc", "state", "sessions", SESSION, "subagent-tracking-state.json");
    mkdirSync(join(subdir, ".omc", "state", "sessions", SESSION), { recursive: true });
    writeFileSync(legacyTracking, readFileSync(rootTracking, "utf8"));
    rmSync(rootTracking, { force: true });

    processSubagentStop({
      session_id: SESSION,
      transcript_path: "",
      cwd: subdir,
      permission_mode: "default",
      hook_event_name: "SubagentStop",
      agent_id: "ag-legacy-resume",
      agent_type: ARCHITECT,
      last_assistant_message: ARCHITECT_BLOCK,
    });

    const record = readReviewRecords(repo).find((entry) => entry.agent_id === "ag-legacy-resume");
    expect(record).toMatchObject({ valid: true, invalidReason: null });
  });

  it("reads legacy subdirectory review records alongside normalized records", () => {
    const subdir = join(repo, "packages", "app");
    const legacyDir = join(subdir, ".omc", "ultragoal");
    mkdirSync(legacyDir, { recursive: true });
    const legacyRecord = { ts: "2026-01-01T00:00:00.000Z", session_id: SESSION, agent_id: "ag-legacy-record", agent_type: ARCHITECT, head: null, dirtyHash: null, startDirtyHash: null, verdict: "CLEAR", source: "last_assistant_message", valid: true, invalidReason: null };
    writeFileSync(join(legacyDir, "review-records.jsonl"), `${JSON.stringify(legacyRecord)}\n`);

    expect(readReviewRecords(subdir).some((entry) => entry.agent_id === "ag-legacy-record")).toBe(true);
  });

  it("clears legacy subdirectory tracking state on cleanup", () => {
    const subdir = join(repo, "packages", "app");
    mkdirSync(subdir, { recursive: true });
    processSubagentStart({
      session_id: SESSION,
      transcript_path: "",
      cwd: subdir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: "ag-clear-legacy",
      agent_type: ARCHITECT,
      prompt: "review the change",
    });
    flushPendingWrites();
    const rootTracking = join(repo, ".omc", "state", "sessions", SESSION, "subagent-tracking-state.json");
    const legacyTracking = join(subdir, ".omc", "state", "sessions", SESSION, "subagent-tracking-state.json");
    mkdirSync(join(subdir, ".omc", "state", "sessions", SESSION), { recursive: true });
    writeFileSync(legacyTracking, readFileSync(rootTracking, "utf8"));
    rmSync(rootTracking, { force: true });

    expect(readTrackingState(subdir).agents.some((agent) => agent.agent_id === "ag-clear-legacy")).toBe(true);
    clearTrackingState(subdir, SESSION);

    expect(existsSync(legacyTracking)).toBe(false);
    expect(readTrackingState(subdir, SESSION).agents).toEqual([]);
  });

  it("takes the agent type from the tracked state when the stop carries none", () => {
    start("ag-arch", ARCHITECT);
    stop("ag-arch", "", ARCHITECT_BLOCK);

    const [record] = readReviewRecords(repo);
    expect(record?.agent_type).toBe(ARCHITECT);
  });

  it("writes nothing for a stop held back by the completion gate", () => {
    process.env.OMC_SUBAGENT_STOP_GATE = "1";
    start("ag-arch", ARCHITECT);
    const out = stop("ag-arch", ARCHITECT, "");
    expect(out.decision).toBe("block");
    expect(readReviewRecords(repo)).toEqual([]);
  });

  it("writes nothing for a role that is not a reviewer", () => {
    start("ag-exec", "oh-my-claudecode:executor");
    stop("ag-exec", "oh-my-claudecode:executor", "architectStatus: CLEAR");
    expect(readReviewRecords(repo)).toEqual([]);
  });
});
