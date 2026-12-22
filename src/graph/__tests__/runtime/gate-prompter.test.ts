import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";

import type { GhRunner } from "../../../factory/map-ingest.js";
import {
  createGatePrompter,
  listOpenGates,
  writeGateDecision,
} from "../../runtime/remote-approval.js";
import type { GateRequest } from "../../runtime/types.js";

const MIN = 60_000;
const START = 1_700_000_000_000;

const tempDirs: string[] = [];

function makeRunsRoot(runId: string): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "omc-gate-prompter-"));
  tempDirs.push(root);
  mkdirSync(join(root, runId), { recursive: true });
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function request(overrides: Partial<GateRequest> = {}): GateRequest {
  return {
    run_id: "run-gate-files",
    node_id: "merge-gate",
    activation_id: "merge-act0",
    title: "Wait for pull request 7",
    gate: { type: "gh_pr", number: 7 },
    timeout_ms: 600 * MIN,
    escalate: false,
    ...overrides,
  };
}

/** Fake gh answering `gh pr view` with the given JSON. */
function ghAnswering(json: unknown): GhRunner {
  return () => ({ status: 0, stdout: JSON.stringify(json), stderr: "" });
}

describe("gate prompter pending record", () => {
  it("open writes one pending record of kind gate that lists as an open gate", () => {
    const runsRoot = makeRunsRoot("run-gate-files");
    const prompter = createGatePrompter({ runsRoot, runId: "run-gate-files", ghRunner: ghAnswering({ state: "OPEN" }) });
    prompter.open(request(), START);
    const [open] = listOpenGates(runsRoot);
    expect(open).toMatchObject({
      run_id: "run-gate-files",
      activation_id: "merge-act0",
      node_id: "merge-gate",
      created_at: new Date(START).toISOString(),
      gate: { gate: { type: "gh_pr", number: 7 }, timeout_ms: 600 * MIN },
    });
  });

  it("a reopened gate keeps its original created_at", () => {
    const runsRoot = makeRunsRoot("run-gate-files");
    const prompter = createGatePrompter({ runsRoot, runId: "run-gate-files", ghRunner: ghAnswering({ state: "OPEN" }) });
    prompter.open(request(), START);
    prompter.open(request(), START + 10 * MIN);
    expect(listOpenGates(runsRoot)).toHaveLength(1);
    expect(listOpenGates(runsRoot)[0]?.created_at).toBe(new Date(START).toISOString());
  });
});

describe("gate prompter poll", () => {
  it("returns null while the pull request is open", () => {
    const runsRoot = makeRunsRoot("run-gate-files");
    const prompter = createGatePrompter({ runsRoot, runId: "run-gate-files", ghRunner: ghAnswering({ state: "OPEN" }) });
    prompter.open(request(), START);
    expect(prompter.poll(request(), START + MIN)).toBeNull();
  });

  it("returns satisfied once the pull request is merged", () => {
    const runsRoot = makeRunsRoot("run-gate-files");
    const prompter = createGatePrompter({
      runsRoot,
      runId: "run-gate-files",
      ghRunner: ghAnswering({ state: "MERGED", mergedAt: new Date(START + MIN).toISOString() }),
    });
    prompter.open(request(), START);
    expect(prompter.poll(request(), START + MIN)).toBe("satisfied");
  });

  it("returns failed and calls the notifier once when escalation is on", () => {
    const runsRoot = makeRunsRoot("run-gate-files");
    const messages: string[] = [];
    const prompter = createGatePrompter({
      runsRoot,
      runId: "run-gate-files",
      ghRunner: ghAnswering({ state: "CLOSED", mergedAt: null }),
      notifier: (message) => void messages.push(message),
    });
    prompter.open(request({ escalate: true }), START);
    expect(prompter.poll(request({ escalate: true }), START + MIN)).toBe("failed");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("merge-gate");
  });

  it("returns expired at the deadline without a notification when escalation is off", () => {
    const runsRoot = makeRunsRoot("run-gate-files");
    const messages: string[] = [];
    const prompter = createGatePrompter({
      runsRoot,
      runId: "run-gate-files",
      ghRunner: ghAnswering({ state: "OPEN" }),
      notifier: (message) => void messages.push(message),
    });
    prompter.open(request({ timeout_ms: 5 * MIN }), START);
    expect(prompter.poll(request({ timeout_ms: 5 * MIN }), START + 6 * MIN)).toBe("expired");
    expect(messages).toEqual([]);
  });
});

describe("gate prompter diagnosis", () => {
  it("reports a diagnosis once per change, not on every poll", () => {
    const runsRoot = makeRunsRoot("run-gate-files");
    let reply: { status: number | null; stdout: string; stderr: string } = { status: 1, stdout: "", stderr: "boom" };
    const lines: string[] = [];
    const prompter = createGatePrompter({
      runsRoot,
      runId: "run-gate-files",
      ghRunner: () => reply,
      reporter: (line) => void lines.push(line),
    });
    prompter.open(request(), START);
    expect(prompter.poll(request(), START + MIN)).toBeNull();
    expect(prompter.poll(request(), START + 2 * MIN)).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("gh call failed");

    reply = { status: null, stdout: "", stderr: "" };
    expect(prompter.poll(request(), START + 3 * MIN)).toBeNull();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("gh unavailable");

    reply = { status: 0, stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
    expect(prompter.poll(request(), START + 4 * MIN)).toBeNull();
    expect(lines).toHaveLength(2);
  });
});

describe("gate decision file", () => {
  it("a satisfied decision written by gate check is seen by poll even while gh says open", () => {
    const runsRoot = makeRunsRoot("run-gate-files");
    const prompter = createGatePrompter({ runsRoot, runId: "run-gate-files", ghRunner: ghAnswering({ state: "OPEN" }) });
    prompter.open(request(), START);
    writeGateDecision(runsRoot, "run-gate-files", "merge-act0", "omc gate check");
    expect(prompter.poll(request(), START + MIN)).toBe("satisfied");
  });

  it("close retires the pending record", () => {
    const runsRoot = makeRunsRoot("run-gate-files");
    const prompter = createGatePrompter({ runsRoot, runId: "run-gate-files", ghRunner: ghAnswering({ state: "OPEN" }) });
    prompter.open(request(), START);
    prompter.close(request());
    expect(listOpenGates(runsRoot)).toEqual([]);
  });
});
