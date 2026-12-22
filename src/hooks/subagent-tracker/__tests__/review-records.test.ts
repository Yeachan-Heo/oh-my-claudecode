import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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

  it("reads the last architectStatus line of the architect report", () => {
    expect(reviewVerdictOf("architect", "architectStatus: WATCH\nlater text\narchitectStatus: CLEAR")).toBe("CLEAR");
  });

  it("does not read a longer word as an architect verdict", () => {
    expect(reviewVerdictOf("architect", "architectStatus: BLOCKED")).toBeNull();
  });

  it("reads the VERDICT marker of the critic report", () => {
    expect(reviewVerdictOf("critic", "**VERDICT: REJECT**\nthe plan has gaps")).toBe("REJECT");
  });

  it("keeps the dev reading when the switch is unset: the last VERDICT match anywhere in the report", () => {
    expect(reviewVerdictOf("critic", "**VERDICT: REJECT**\nVERDICT: APPROVE")).toBe("APPROVE");
    expect(reviewVerdictOf("critic", "Overall the VERDICT: APPROVE holds.")).toBe("APPROVE");
  });

  describe("with OMC_SUBAGENT_REPORT_STRICT=1", () => {
    beforeEach(() => {
      process.env[SWITCH] = "1";
    });

    it("reads the critic verdict only from a line that starts with the VERDICT marker", () => {
      expect(reviewVerdictOf("critic", "**VERDICT: REJECT**\n\n**Critical Findings**:\n1. Cannot grant VERDICT: APPROVE until the auth bypass is fixed.")).toBe("REJECT");
      expect(reviewVerdictOf("critic", "**VERDICT: REJECT**\nNote: not VERDICT: APPROVED")).toBe("REJECT");
      expect(reviewVerdictOf("critic", "**VERDICT: REJECT**\nReference: VERDICT: APPROVE_BLOCKED")).toBe("REJECT");
    });

    it("does not read a longer word as the critic verdict, even on a line of its own", () => {
      expect(reviewVerdictOf("critic", "VERDICT: APPROVED")).toBeNull();
      expect(reviewVerdictOf("critic", "**VERDICT: APPROVE_BLOCKED**")).toBeNull();
    });

    it("reads the first critic verdict line, so a wrapped line later in the report cannot overwrite it", () => {
      expect(reviewVerdictOf("critic", "**VERDICT: REJECT**\nThe reviewer wrote the sentence so that\nVERDICT: APPROVE cannot be granted.")).toBe("REJECT");
      expect(reviewVerdictOf("critic", "**VERDICT: REJECT**\nVERDICT: APPROVE_BLOCKED\nVERDICT: APPROVED")).toBe("REJECT");
    });

    it("reads a critic verdict line with a list, quote or heading prefix", () => {
      expect(reviewVerdictOf("critic", "- **VERDICT: REJECT**\nthe plan has gaps")).toBe("REJECT");
      expect(reviewVerdictOf("critic", "> VERDICT: ITERATE\nthe plan has gaps")).toBe("ITERATE");
      expect(reviewVerdictOf("critic", "## VERDICT: APPROVE\nthe plan is sound")).toBe("APPROVE");
    });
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

  it("keeps review records aligned when start, stop and the reader run from a git subdirectory", () => {
    const subdir = join(repo, "docs");
    mkdirSync(subdir);
    processSubagentStart({
      session_id: SESSION,
      transcript_path: "",
      cwd: subdir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: "ag-sub",
      agent_type: ARCHITECT,
      prompt: "review the change",
    });
    processSubagentStop({
      session_id: SESSION,
      transcript_path: "",
      cwd: subdir,
      permission_mode: "default",
      hook_event_name: "SubagentStop",
      agent_id: "ag-sub",
      agent_type: ARCHITECT,
      last_assistant_message: ARCHITECT_BLOCK,
    });

    const [record] = readReviewRecords(subdir);
    expect(record).toMatchObject({ agent_id: "ag-sub", verdict: "BLOCK" });
    expect(existsSync(join(repo, ".omc", "ultragoal", "review-records.jsonl"))).toBe(true);
    expect(existsSync(join(subdir, ".omc", "ultragoal", "review-records.jsonl"))).toBe(false);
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
