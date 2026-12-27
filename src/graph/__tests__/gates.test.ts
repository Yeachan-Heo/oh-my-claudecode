import { describe, expect, it } from "vitest";

import type { GhRunner } from "../../factory/map-ingest.js";
import { evaluateGate } from "../gates.js";

const MIN = 60_000;
const START = 1_000_000_000;

/** Fake `gh`: records every call and answers with the given status and stdout. */
function fakeGh(stdout: string, status: number | null = 0) {
  const calls: string[][] = [];
  const run: GhRunner = (args) => {
    calls.push([...args]);
    return { status, stdout, stderr: "" };
  };
  return { run, calls };
}

describe("evaluateGate gh event after the deadline", () => {
  const startedAt = 0;
  const timeout = 1_000;
  const fakeGh = (json: object) => () => ({ status: 0, stdout: JSON.stringify(json), stderr: "" });

  it("expires a pull request merged after the deadline", () => {
    const run = fakeGh({ state: "MERGED", mergedAt: new Date(2_000).toISOString() });
    const result = evaluateGate({ gate: { type: "gh_pr", number: 7 }, timeout_ms: timeout }, 3_000, startedAt, run);
    expect(result.status).toBe("expired");
  });

  it("satisfies a pull request merged before the deadline", () => {
    const run = fakeGh({ state: "MERGED", mergedAt: new Date(500).toISOString() });
    const result = evaluateGate({ gate: { type: "gh_pr", number: 7 }, timeout_ms: timeout }, 3_000, startedAt, run);
    expect(result.status).toBe("satisfied");
  });

  it("expires a pull request closed without a merge after the deadline", () => {
    const run = fakeGh({ state: "CLOSED", mergedAt: null, closedAt: new Date(2_000).toISOString() });
    const result = evaluateGate({ gate: { type: "gh_pr", number: 7 }, timeout_ms: timeout }, 3_000, startedAt, run);
    expect(result.status).toBe("expired");
  });

  it("fails a pull request closed without a merge before the deadline", () => {
    const run = fakeGh({ state: "CLOSED", mergedAt: null, closedAt: new Date(500).toISOString() });
    const result = evaluateGate({ gate: { type: "gh_pr", number: 7 }, timeout_ms: timeout }, 3_000, startedAt, run);
    expect(result.status).toBe("failed");
  });

  it("expires a run whose last update came after the deadline", () => {
    const run = fakeGh({ status: "completed", conclusion: "success", updatedAt: new Date(2_000).toISOString() });
    const result = evaluateGate({ gate: { type: "gh_run", run_id: "42" }, timeout_ms: timeout }, 3_000, startedAt, run);
    expect(result.status).toBe("expired");
  });
});

describe("evaluateGate timer", () => {
  const spec = { gate: { type: "timer" as const, wait_ms: 60 * MIN }, timeout_ms: 600 * MIN };

  it("is open at T+59 min and satisfied at T+61 min for a 60 min wait", () => {
    expect(evaluateGate(spec, START + 59 * MIN, START).status).toBe("open");
    expect(evaluateGate(spec, START + 61 * MIN, START).status).toBe("satisfied");
  });

  it("does not call gh for a timer", () => {
    const gh = fakeGh("{}");
    evaluateGate(spec, START + 61 * MIN, START, gh.run);
    expect(gh.calls).toEqual([]);
  });

  it("expires when the timeout passes before the wait", () => {
    const short = { gate: { type: "timer" as const, wait_ms: 60 * MIN }, timeout_ms: 30 * MIN };
    expect(evaluateGate(short, START + 31 * MIN, START).status).toBe("expired");
  });
});

describe("evaluateGate gh_run", () => {
  const spec = { gate: { type: "gh_run" as const, run_id: "42" }, timeout_ms: 600 * MIN };

  it("asks gh for the run status and conclusion", () => {
    const gh = fakeGh(JSON.stringify({ status: "in_progress", conclusion: "" }));
    evaluateGate(spec, START, START, gh.run);
    expect(gh.calls).toEqual([["run", "view", "42", "--json", "status,conclusion,updatedAt"]]);
  });

  it("passes the repository with -R when the spec names one", () => {
    const gh = fakeGh(JSON.stringify({ status: "in_progress", conclusion: "" }));
    evaluateGate({ ...spec, gate: { type: "gh_run", run_id: "42", repo: "acme/tool" } }, START, START, gh.run);
    expect(gh.calls[0]).toEqual(["run", "view", "42", "--json", "status,conclusion,updatedAt", "-R", "acme/tool"]);
  });

  it("is open while the run is in progress", () => {
    const gh = fakeGh(JSON.stringify({ status: "in_progress", conclusion: "" }));
    expect(evaluateGate(spec, START, START, gh.run).status).toBe("open");
  });

  it("is satisfied when the run completed with success", () => {
    const gh = fakeGh(JSON.stringify({ status: "completed", conclusion: "success" }));
    expect(evaluateGate(spec, START, START, gh.run).status).toBe("satisfied");
  });

  it("fails when the run completed with any other conclusion", () => {
    for (const conclusion of ["failure", "cancelled"]) {
      const gh = fakeGh(JSON.stringify({ status: "completed", conclusion }));
      expect(evaluateGate(spec, START, START, gh.run).status).toBe("failed");
    }
  });
});

describe("evaluateGate gh_pr", () => {
  const spec = { gate: { type: "gh_pr" as const, number: 7 }, timeout_ms: 600 * MIN };

  it("asks gh for the pull request state", () => {
    const gh = fakeGh(JSON.stringify({ state: "OPEN", mergedAt: null }));
    evaluateGate(spec, START, START, gh.run);
    expect(gh.calls).toEqual([["pr", "view", "7", "--json", "state,mergedAt,closedAt"]]);
  });

  it("is satisfied when the pull request is merged", () => {
    const gh = fakeGh(JSON.stringify({ state: "MERGED", mergedAt: new Date(START + MIN).toISOString() }));
    expect(evaluateGate(spec, START, START, gh.run).status).toBe("satisfied");
  });

  it("fails when the pull request is closed without a merge", () => {
    const gh = fakeGh(JSON.stringify({ state: "CLOSED", mergedAt: null }));
    expect(evaluateGate(spec, START, START, gh.run).status).toBe("failed");
  });

  it("is open while the pull request is open", () => {
    const gh = fakeGh(JSON.stringify({ state: "OPEN", mergedAt: null }));
    expect(evaluateGate(spec, START, START, gh.run).status).toBe("open");
  });
});

describe("evaluateGate failures of gh never satisfy the gate", () => {
  const spec = { gate: { type: "gh_pr" as const, number: 7 }, timeout_ms: 600 * MIN };

  it("reports gh unavailable (spawn error) as open with that diagnosis", () => {
    const gh = fakeGh("", null);
    expect(evaluateGate(spec, START, START, gh.run)).toEqual({ status: "open", diagnosis: "gh unavailable" });
  });

  it("stays open even when a stale success reply comes with a spawn error", () => {
    const gh = fakeGh(JSON.stringify({ state: "MERGED", mergedAt: "x" }), null);
    expect(evaluateGate(spec, START, START, gh.run).status).toBe("open");
  });

  it("reports a non-zero exit as open", () => {
    const gh = fakeGh("", 1);
    expect(evaluateGate(spec, START, START, gh.run)).toEqual({ status: "open", diagnosis: "gh call failed" });
  });

  it("reports unreadable output as open", () => {
    const gh = fakeGh("not json", 0);
    expect(evaluateGate(spec, START, START, gh.run)).toEqual({ status: "open", diagnosis: "gh output unreadable" });
  });

  it("expires a gh gate that is still open at the deadline", () => {
    const gh = fakeGh(JSON.stringify({ state: "OPEN", mergedAt: null }));
    expect(evaluateGate(spec, START + 601 * MIN, START, gh.run).status).toBe("expired");
  });
});
