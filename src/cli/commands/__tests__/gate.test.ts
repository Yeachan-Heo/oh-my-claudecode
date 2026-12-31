import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";

import type { GhRunner } from "../../../factory/map-ingest.js";
import { createGatePrompter } from "../../../graph/runtime/remote-approval.js";
import type { GateRequest } from "../../../graph/runtime/types.js";
import { renderGateCheck, runGateCheck } from "../gate.js";

const MIN = 60_000;
const START = 1_700_000_000_000;
const RUN = "run-gate-cli";

const tempDirs: string[] = [];

function makeRunsRoot(): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "omc-gate-cli-"));
  tempDirs.push(root);
  mkdirSync(join(root, RUN), { recursive: true });
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function timerRequest(): GateRequest {
  return {
    run_id: RUN,
    node_id: "wait-hour",
    activation_id: "wait-act0",
    title: "Wait one hour",
    gate: { type: "timer", wait_ms: 60 * MIN },
    timeout_ms: 600 * MIN,
    escalate: false,
  };
}

function ghRequest(): GateRequest {
  return {
    run_id: RUN,
    node_id: "ci-gate",
    activation_id: "ci-act0",
    title: "Wait for run 42",
    gate: { type: "gh_run", run_id: "42" },
    timeout_ms: 600 * MIN,
    escalate: false,
  };
}

const noGh: GhRunner = () => {
  throw new Error("gh must not be called for a timer");
};

describe("omc gate check on a timer gate", () => {
  it("leaves the gate open at T+59 min and satisfies it at T+61 min", () => {
    const runsRoot = makeRunsRoot();
    const prompter = createGatePrompter({ runsRoot, runId: RUN, ghRunner: noGh });
    prompter.open(timerRequest(), START);

    const early = runGateCheck({ runsRoot, now: START + 59 * MIN, ghRunner: noGh });
    expect(early.satisfied).toEqual([]);
    expect(early.still_open).toBe(1);
    expect(prompter.poll(timerRequest(), START + 59 * MIN)).toBeNull();

    const late = runGateCheck({ runsRoot, now: START + 61 * MIN, ghRunner: noGh });
    expect(late.satisfied).toEqual([{ run_id: RUN, activation_id: "wait-act0" }]);
    expect(existsSync(join(runsRoot, RUN, "approvals", "decisions", "wait-act0.json"))).toBe(true);
    expect(prompter.poll(timerRequest(), START + 61 * MIN)).toBe("satisfied");
  });

  it("writes the decision with kind gate", () => {
    const runsRoot = makeRunsRoot();
    createGatePrompter({ runsRoot, runId: RUN, ghRunner: noGh }).open(timerRequest(), START);
    runGateCheck({ runsRoot, now: START + 61 * MIN, ghRunner: noGh });
    const decision = JSON.parse(readFileSync(join(runsRoot, RUN, "approvals", "decisions", "wait-act0.json"), "utf8"));
    expect(decision).toMatchObject({ kind: "gate", outcome: "satisfied", decided_by: "omc gate check" });
  });
});

describe("omc gate check on a gh_run gate", () => {
  it("satisfies the gate once gh reports a successful completion", () => {
    const runsRoot = makeRunsRoot();
    const gh: GhRunner = () => ({
      status: 0,
      stdout: JSON.stringify({ status: "completed", conclusion: "success" }),
      stderr: "",
    });
    createGatePrompter({ runsRoot, runId: RUN, ghRunner: gh }).open(ghRequest(), START);
    const result = runGateCheck({ runsRoot, now: START + MIN, ghRunner: gh });
    expect(result.satisfied).toEqual([{ run_id: RUN, activation_id: "ci-act0" }]);
  });

  it("leaves the gate open while gh reports the run in progress", () => {
    const runsRoot = makeRunsRoot();
    const gh: GhRunner = () => ({ status: 0, stdout: JSON.stringify({ status: "in_progress", conclusion: "" }), stderr: "" });
    createGatePrompter({ runsRoot, runId: RUN, ghRunner: gh }).open(ghRequest(), START);
    const result = runGateCheck({ runsRoot, now: START + MIN, ghRunner: gh });
    expect(result.satisfied).toEqual([]);
    expect(result.still_open).toBe(1);
  });
});

describe("omc gate check on a graph gate that gh cannot answer", () => {
  it("keeps the gate open and reports the diagnosis in the result and in the text", () => {
    const runsRoot = makeRunsRoot();
    const gh: GhRunner = () => ({ status: 1, stdout: "", stderr: "boom" });
    createGatePrompter({ runsRoot, runId: RUN, ghRunner: gh }).open(ghRequest(), START);
    const result = runGateCheck({ runsRoot, now: START + MIN, ghRunner: gh });
    expect(result.still_open).toBe(1);
    expect(result.diagnoses).toEqual([{ run_id: RUN, activation_id: "ci-act0", diagnosis: "gh call failed" }]);
    expect(renderGateCheck(result)).toContain("open, check failed: run run-gate-cli, activation ci-act0: gh call failed");
  });
});

describe("omc gate check reports failed and expired graph gates", () => {
  it("lists a closed pull request and a passed deadline with their run and activation", () => {
    const runsRoot = makeRunsRoot();
    const closed: GhRunner = () => ({ status: 0, stdout: JSON.stringify({ state: "CLOSED", mergedAt: null }), stderr: "" });
    const prompter = createGatePrompter({ runsRoot, runId: RUN, ghRunner: closed });
    prompter.open({ ...ghRequest(), activation_id: "pr-act0", gate: { type: "gh_pr", number: 7 } }, START);
    prompter.open({ ...timerRequest(), timeout_ms: 5 * MIN }, START);
    const result = runGateCheck({ runsRoot, now: START + 6 * MIN, ghRunner: closed });
    expect(result.satisfied).toEqual([]);
    expect(result.failed).toEqual([{ run_id: RUN, activation_id: "pr-act0" }]);
    expect(result.expired).toEqual([{ run_id: RUN, activation_id: "wait-act0" }]);
    const text = renderGateCheck(result);
    expect(text).toContain("failed: run run-gate-cli, activation pr-act0");
    expect(text).toContain("expired: run run-gate-cli, activation wait-act0");
  });
});

describe("omc gate check --tasks keeps the stored state when gh cannot answer", () => {
  it("does not reopen a satisfied or a failed gate after a failed gh call", () => {
    const runsRoot = makeRunsRoot();
    const tasksFile = join(runsRoot, "list.json");
    writeFileSync(
      tasksFile,
      JSON.stringify({
        items: [
          { content: "Merge the pull request", status: "pending", gate: { type: "gh_pr", number: 7 } },
          { content: "Wait for the run", status: "pending", gate: { type: "gh_run", id: "42" } },
        ],
      }),
    );
    let pr = { status: 0 as number | null, stdout: JSON.stringify({ state: "MERGED", mergedAt: "2026-12-18T10:00:00Z" }), stderr: "" };
    let run = { status: 0 as number | null, stdout: JSON.stringify({ status: "completed", conclusion: "failure" }), stderr: "" };
    const gh: GhRunner = (args) => (args[0] === "pr" ? pr : run);
    const first = runGateCheck({ runsRoot, now: START, ghRunner: gh, tasksFile });
    expect(first.tasks).toEqual({ file: tasksFile, satisfied: 1, open: 1 });

    pr = { status: null, stdout: "", stderr: "" };
    run = { status: 1, stdout: "", stderr: "boom" };
    const second = runGateCheck({ runsRoot, now: START, ghRunner: gh, tasksFile });
    expect(second.tasks).toEqual({
      file: tasksFile,
      satisfied: 1,
      open: 1,
      diagnoses: [
        { task: "Merge the pull request", diagnosis: "gh unavailable" },
        { task: "Wait for the run", diagnosis: "gh call failed" },
      ],
    });
    const saved = JSON.parse(readFileSync(tasksFile, "utf8"));
    expect(saved.items[0].gate.state).toBe("satisfied");
    expect(saved.items[1].gate.state).toBe("failed");
  });
});

describe("omc gate check --tasks", () => {
  it("sets the state of each gated task of the list file", () => {
    const runsRoot = makeRunsRoot();
    const tasksFile = join(runsRoot, "list.json");
    writeFileSync(
      tasksFile,
      JSON.stringify({
        items: [
          { content: "Wait until the release window", status: "pending", gate: { type: "timer", until: "2026-12-18T10:00:00.000Z" } },
          { content: "Merge the pull request", status: "pending", gate: { type: "gh_pr", number: 7 } },
          { content: "Write the notes", status: "pending" },
        ],
      }),
    );
    const gh: GhRunner = () => ({ status: 0, stdout: JSON.stringify({ state: "OPEN", mergedAt: null }), stderr: "" });
    const result = runGateCheck({
      runsRoot,
      now: Date.parse("2026-12-18T11:00:00.000Z"),
      ghRunner: gh,
      tasksFile,
    });
    const saved = JSON.parse(readFileSync(tasksFile, "utf8"));
    expect(saved.items[0].gate.state).toBe("satisfied");
    expect(saved.items[1].gate.state).toBe("open");
    expect(saved.items[2].gate).toBeUndefined();
    expect(result.tasks).toEqual({ file: tasksFile, satisfied: 1, open: 1 });
  });
});
