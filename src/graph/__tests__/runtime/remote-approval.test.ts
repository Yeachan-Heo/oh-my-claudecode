/**
 * Remote approval gate tests: pending/decision artifact lifecycle,
 * fail-closed parsing, timeout policy, and CLI-facing list/decide helpers.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createGatePrompter,
  createHumanAskPrompter,
  createRemoteApprovalGate,
  listPendingApprovals,
  parseDecisionArtifact,
  readRecordedApprovalDecision,
  writeApprovalDecision,
  writeGateDecision,
  writeHumanAnswer,
} from "../../runtime/remote-approval.js";
import {
  PUBLISH_LIMIT_BYTES,
  listRunArtifacts,
  sha256Hex,
} from "../../runtime/human-ask-files.js";
import { resolveRunDirHandle } from "../../runtime/run-dir.js";
import type { ApprovalRequest, GateRequest, HumanAskRequest } from "../../runtime/types.js";

const REQUEST: ApprovalRequest = {
  run_id: "run-1",
  node_id: "gate-1",
  activation_id: "act-1",
  prompt_text: "Deploy to staging?",
};

const tempDirs: string[] = [];

function makeRunsRoot(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "omc-remote-approval-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

/** Sleep stub that writes a decision artifact after N polls. */
function decisionAfter(
  runsRoot: string,
  record: unknown,
  afterPolls: number,
  raw = false,
): (ms: number) => Promise<void> {
  let calls = 0;
  return async () => {
    calls += 1;
    if (calls === afterPolls) {
      const dir = join(runsRoot, "run-1", "approvals", "decisions");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "act-1.json"),
        raw ? String(record) : JSON.stringify(record),
      );
    }
  };
}

describe("createRemoteApprovalGate", () => {
  it("persists a pending artifact and resolves an approved decision", async () => {
    const runsRoot = makeRunsRoot();
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      sleep: decisionAfter(runsRoot, { decision: "approved", decided_at: "2026-01-01T00:00:00Z" }, 1),
    });

    const decision = await gate.prompt(REQUEST);
    expect(decision).toBe("approved");

    // Pending artifact retired after resolution.
    const pendingPath = join(runsRoot, "run-1", "approvals", "pending", "act-1.json");
    expect(existsSync(pendingPath)).toBe(false);
  });

  it("resolves denied and keeps a well-formed decision record", async () => {
    const runsRoot = makeRunsRoot();
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      sleep: decisionAfter(runsRoot, { decision: "denied", decided_by: "alice", decided_at: "2026-01-01T00:00:00Z" }, 1),
    });

    expect(await gate.prompt(REQUEST)).toBe("denied");
  });

  it("ignores malformed decision files and keeps waiting", async () => {
    const runsRoot = makeRunsRoot();
    // Poll 1: garbage JSON. Poll 2: unknown decision value. Poll 3: valid.
    let calls = 0;
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      sleep: async () => {
        calls += 1;
        const dir = join(runsRoot, "run-1", "approvals", "decisions");
        mkdirSync(dir, { recursive: true });
        if (calls === 1) writeFileSync(join(dir, "act-1.json"), "not json");
        if (calls === 2) writeFileSync(join(dir, "act-1.json"), JSON.stringify({ decision: "maybe" }));
        if (calls === 3) writeFileSync(join(dir, "act-1.json"), JSON.stringify({ decision: "approved" }));
      },
    });

    expect(await gate.prompt(REQUEST)).toBe("approved");
  });

  it("fires the notifier once with the pending record", async () => {
    const runsRoot = makeRunsRoot();
    const seen: unknown[] = [];
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      notifier: async (request, record) => {
        seen.push([request, record]);
      },
      sleep: decisionAfter(runsRoot, { decision: "approved" }, 1),
    });

    await gate.prompt(REQUEST);
    expect(seen).toHaveLength(1);
    const [, record] = seen[0] as [unknown, { run_id: string; prompt_text: string }];
    expect(record.run_id).toBe("run-1");
    expect(record.prompt_text).toBe("Deploy to staging?");
  });

  it("swallows notifier errors", async () => {
    const runsRoot = makeRunsRoot();
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      notifier: () => {
        throw new Error("telegram down");
      },
      sleep: decisionAfter(runsRoot, { decision: "denied" }, 1),
    });

    expect(await gate.prompt(REQUEST)).toBe("denied");
  });

  it("applies the default timeout policy (deny, fail closed)", async () => {
    const runsRoot = makeRunsRoot();
    let clock = 0;
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      timeoutMs: 10_000,
      pollIntervalMs: 60_000,
      now: () => clock,
      sleep: async () => {
        clock += 60_000;
      },
    });

    expect(await gate.prompt(REQUEST)).toBe("denied");
  });

  it("applies an explicit approve timeout policy", async () => {
    const runsRoot = makeRunsRoot();
    let clock = 0;
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      timeoutMs: 10_000,
      timeoutPolicy: "approved",
      pollIntervalMs: 60_000,
      now: () => clock,
      sleep: async () => {
        clock += 60_000;
      },
    });

    expect(await gate.prompt(REQUEST)).toBe("approved");
  });

  it("rejects traversal-shaped activation ids", async () => {
    const runsRoot = makeRunsRoot();
    const gate = createRemoteApprovalGate({ runsRoot, runId: "run-1" });
    await expect(
      gate.prompt({ ...REQUEST, activation_id: "../escape" }),
    ).rejects.toThrow();
  });
});

describe("parseDecisionArtifact", () => {
  it("accepts well-formed decisions", () => {
    expect(
      parseDecisionArtifact('{"decision":"approved","decided_by":"alice"}'),
    ).toEqual({ decision: "approved", decided_at: expect.any(String), decided_by: "alice" });
  });

  it("rejects malformed payloads", () => {
    expect(parseDecisionArtifact("not json")).toBeNull();
    expect(parseDecisionArtifact('{"decision":"maybe"}')).toBeNull();
    expect(parseDecisionArtifact("[]")).toBeNull();
    expect(parseDecisionArtifact('{"decision":"approved","decided_by":42}')).toBeNull();
    expect(parseDecisionArtifact('{"decision":"approved","decided_at":42}')).toBeNull();
  });
});

describe("listPendingApprovals / writeApprovalDecision", () => {
  it("round-trips a pending request through decide", async () => {
    const runsRoot = makeRunsRoot();
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      // Never resolves on its own; sleep drives the poll loop until aborted.
      sleep: () => new Promise(() => {}),
    });
    const promptPromise = gate.prompt(REQUEST);

    // Let the gate write its pending artifact.
    await new Promise((resolve) => setTimeout(resolve, 20));

    const entries = listPendingApprovals(runsRoot);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      run_id: "run-1",
      activation_id: "act-1",
      node_id: "gate-1",
      prompt_text: "Deploy to staging?",
    });

    const record = writeApprovalDecision(runsRoot, "run-1", "act-1", "denied", "cli");
    expect(record.decision).toBe("denied");
    expect(record.decided_by).toBe("cli");

    const raw = JSON.parse(
      readFileSync(join(runsRoot, "run-1", "approvals", "decisions", "act-1.json"), "utf8"),
    );
    expect(raw.decision).toBe("denied");

    promptPromise.catch(() => {});
  });

  it("returns empty for a missing runs root and skips unreadable runs", () => {
    expect(listPendingApprovals(join(tmpdir(), "omc-does-not-exist-xyz"))).toEqual([]);
  });
});

describe("writeApprovalDecision fail-closed", () => {
  it("refuses to write a decision for an unknown run directory", () => {
    const runsRoot = makeRunsRoot();
    expect(() =>
      writeApprovalDecision(runsRoot, "typo-run", "act-1", "approved", "cli"),
    ).toThrow(/unknown run/);
    // Nothing was created as a side effect.
    expect(existsSync(join(runsRoot, "typo-run"))).toBe(false);
  });
});

describe("approval decisions: the first decision stands, and approved and denied are logged alike", () => {
  const approvalLog = (runsRoot: string): Array<Record<string, unknown>> => {
    const path = join(runsRoot, "run-1", "approvals", "answers.log");
    return existsSync(path)
      ? readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  };

  it("refuses a second decision, keeps the first, and logs both", () => {
    const runsRoot = makeRunsRoot();
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    writeApprovalDecision(runsRoot, "run-1", "act-1", "approved", "alice");
    expect(() => writeApprovalDecision(runsRoot, "run-1", "act-1", "denied", "bob")).toThrow(/already decided/);
    const kept = JSON.parse(readFileSync(join(runsRoot, "run-1", "approvals", "decisions", "act-1.json"), "utf8")) as { decision: string };
    expect(kept.decision).toBe("approved");
    expect(approvalLog(runsRoot)).toEqual([
      expect.objectContaining({ event: "recorded", activation_id: "act-1", decision: "approved" }),
      expect.objectContaining({ event: "refused", activation_id: "act-1", decision: "denied", reason: "already decided" }),
    ]);
  });

  it("logs a denied decision that the gate returns, as it logs an approved one", async () => {
    const runsRoot = makeRunsRoot();
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      sleep: decisionAfter(runsRoot, { decision: "denied", decided_at: "2026-01-01T00:00:00Z" }, 1),
    });
    expect(await gate.prompt(REQUEST)).toBe("denied");
    expect(approvalLog(runsRoot)).toEqual([
      expect.objectContaining({ event: "accepted", activation_id: "act-1", decision: "denied" }),
    ]);
  });
});

describe("gate activations are decided by omc gate check, not approvals decide", () => {
  const GATE_REQUEST: GateRequest = {
    run_id: "run-1",
    node_id: "gate-1",
    activation_id: "act-1",
    title: "Wait for timer",
    gate: { type: "timer", wait_ms: 60_000 },
    timeout_ms: 600_000,
    escalate: false,
  };

  it("refuses an approved or denied decision for an open gate and writes no decision file", () => {
    const runsRoot = makeRunsRoot();
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    createGatePrompter({ runsRoot, runId: "run-1" }).open(GATE_REQUEST, Date.now());
    expect(() => writeApprovalDecision(runsRoot, "run-1", "act-1", "approved", "cli")).toThrow(/omc gate check/);
    expect(() => writeApprovalDecision(runsRoot, "run-1", "act-1", "denied", "cli")).toThrow(/omc gate check/);
    expect(existsSync(join(runsRoot, "run-1", "approvals", "decisions", "act-1.json"))).toBe(false);
  });

  it("still records a plain approval for an activation with no open gate", () => {
    const runsRoot = makeRunsRoot();
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    writeApprovalDecision(runsRoot, "run-1", "act-2", "approved", "cli");
    expect(readRecordedApprovalDecision(runsRoot, "run-1", "act-2")).toBe("approved");
  });

  it("lets writeGateDecision satisfy the gate that the poll then reports", () => {
    const runsRoot = makeRunsRoot();
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    const prompter = createGatePrompter({ runsRoot, runId: "run-1" });
    prompter.open(GATE_REQUEST, Date.now());
    writeGateDecision(runsRoot, "run-1", "act-1", "cli");
    expect(prompter.poll(GATE_REQUEST, Date.now())).toBe("satisfied");
  });
});

describe("createRemoteApprovalGate abort", () => {
  it("resolves denied when the signal is already aborted", async () => {
    const runsRoot = makeRunsRoot();
    const controller = new AbortController();
    controller.abort();
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      signal: controller.signal,
      sleep: async () => {},
    });

    expect(await gate.prompt(REQUEST)).toBe("denied");
    expect(
      existsSync(join(runsRoot, "run-1", "approvals", "pending", "act-1.json")),
    ).toBe(false);
  });
});

describe("approval artifact containment (#4011 follow-up)", () => {
  /**
   * The approval artifacts live two components below the run directory, so the
   * nested traversal is the boundary that matters: if `approvals` or its child
   * is swapped for a symlink after the run directory is validated, a remote
   * approval must fail closed rather than write or poll a trust decision
   * outside the contained run. On Darwin this exercises the native
   * openat/mkdirat backend; on Linux the procfs-relative one.
   */
  function prepareRun(runsRoot: string, runId: string): string {
    const gate = createRemoteApprovalGate({ runsRoot, runId, sleep: async () => {} });
    void gate;
    const runDir = join(runsRoot, runId);
    mkdirSync(runDir, { recursive: true });
    return runDir;
  }

  it("refuses to publish a decision through a symlinked approvals directory", () => {
    const runsRoot = makeRunsRoot();
    const runDir = prepareRun(runsRoot, "run-swap-approvals");
    const outside = join(runsRoot, "outside-approvals");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(runDir, "approvals"), "dir");

    expect(() =>
      writeApprovalDecision(runsRoot, "run-swap-approvals", "act-1", "approved", "cli"),
    ).toThrow(/symbolic link/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses to publish a decision through a symlinked decisions directory", () => {
    const runsRoot = makeRunsRoot();
    const runDir = prepareRun(runsRoot, "run-swap-decisions");
    const outside = join(runsRoot, "outside-decisions");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(runDir, "approvals"), { recursive: true });
    symlinkSync(outside, join(runDir, "approvals", "decisions"), "dir");

    expect(() =>
      writeApprovalDecision(runsRoot, "run-swap-decisions", "act-1", "approved", "cli"),
    ).toThrow(/symbolic link/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses to publish a pending artifact through a symlinked pending directory", async () => {
    const runsRoot = makeRunsRoot();
    const runDir = prepareRun(runsRoot, "run-1");
    const outside = join(runsRoot, "outside-pending");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(runDir, "approvals"), { recursive: true });
    symlinkSync(outside, join(runDir, "approvals", "pending"), "dir");

    const gate = createRemoteApprovalGate({ runsRoot, runId: "run-1", sleep: async () => {} });
    await expect(gate.prompt(REQUEST)).rejects.toThrow(/symbolic link/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("never reads a decision planted behind a symlinked decisions directory", async () => {
    const runsRoot = makeRunsRoot();
    const runDir = prepareRun(runsRoot, "run-1");
    const outside = join(runsRoot, "outside-planted");
    mkdirSync(outside, { recursive: true });
    writeFileSync(
      join(outside, "act-1.json"),
      JSON.stringify({ decision: "approved", decided_by: "attacker" }),
    );
    mkdirSync(join(runDir, "approvals", "pending"), { recursive: true });
    symlinkSync(outside, join(runDir, "approvals", "decisions"), "dir");

    // A forged approval outside the run directory must not resolve the gate:
    // the poll times out and the fail-closed timeout policy applies instead.
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      timeoutMs: 0,
      sleep: async () => {},
    });
    expect(await gate.prompt(REQUEST)).toBe("denied");
  });

  it("skips runs whose pending directory is a symlink when listing", () => {
    const runsRoot = makeRunsRoot();
    const runDir = prepareRun(runsRoot, "run-listed");
    const outside = join(runsRoot, "outside-listed");
    mkdirSync(outside, { recursive: true });
    writeFileSync(
      join(outside, "act-9.json"),
      JSON.stringify({
        run_id: "run-listed",
        node_id: "gate-9",
        activation_id: "act-9",
        prompt_text: "forged",
        created_at: new Date().toISOString(),
      }),
    );
    mkdirSync(join(runDir, "approvals"), { recursive: true });
    symlinkSync(outside, join(runDir, "approvals", "pending"), "dir");

    expect(listPendingApprovals(runsRoot)).toEqual([]);
  });
});

describe("human-ask file protocol (E12-05 sub-steps 4-5)", () => {
  const FIELDS = [
    { name: "env", type: "enum" as const, required: true, values: ["staging", "prod"] },
  ];
  const FILE_FIELDS = [{ name: "report", type: "filepath" as const, required: true }];
  const ASK = (fields: HumanAskRequest["fields"] = FIELDS, publish: string[] = []): HumanAskRequest => ({
    run_id: "run-1",
    node_id: "ask",
    activation_id: "ask-act0",
    prompt_text: "Which environment?",
    fields,
    publish,
    timeout_ms: 60_000,
  });

  /** Project root with a run directory; the answer CLI resolves paths against the project root. */
  function setupProject(): { projectRoot: string; runsRoot: string; runDir: string } {
    const projectRoot = makeRunsRoot();
    const runsRoot = join(projectRoot, ".omc", "graph-runs");
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    return { projectRoot, runsRoot, runDir: join(runsRoot, "run-1") };
  }

  it("open writes the pending question once and keeps its deadline across a resume", () => {
    const { projectRoot, runsRoot } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    const deadline = prompter.open(ASK(), Date.parse("2026-01-01T00:00:00Z"));
    expect(deadline).toBe(Date.parse("2026-01-01T00:01:00Z"));
    const pending = JSON.parse(
      readFileSync(join(runsRoot, "run-1", "approvals", "pending", "ask-act0.json"), "utf8"),
    );
    expect(pending).toMatchObject({ kind: "answer", deadline_at: "2026-01-01T00:01:00.000Z" });
    // Resumed later: the original deadline survives.
    expect(prompter.open(ASK(), Date.parse("2026-01-01T00:30:00Z"))).toBe(deadline);
    expect(listPendingApprovals(runsRoot)).toEqual([
      expect.objectContaining({ kind: "answer", activation_id: "ask-act0" }),
    ]);
  });

  it("refuses an answer with a wrong enum value and leaves the question open", () => {
    const { projectRoot, runsRoot, runDir } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(), Date.now());
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "qa" }, projectRoot }),
    ).toThrow(/^invalid_request: field env must be one of: staging, prod$/);
    expect(existsSync(join(runDir, "approvals", "decisions", "ask-act0.json"))).toBe(false);
    expect(existsSync(join(runDir, "approvals", "pending", "ask-act0.json"))).toBe(true);
    expect(prompter.poll(ASK())).toBeNull();
  });

  it("refuses unknown fields and missing required fields", () => {
    const { projectRoot, runsRoot } = setupProject();
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(), Date.now());
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "staging", x: 1 }, projectRoot }),
    ).toThrow(/^invalid_request: unknown field x$/);
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: {}, projectRoot }),
    ).toThrow(/^invalid_request: missing required field env$/);
  });

  it("accepts a valid answer and polls it back", () => {
    const { projectRoot, runsRoot } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(), Date.now());
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "staging" }, projectRoot, decidedBy: "alice" });
    expect(prompter.poll(ASK())).toEqual({ env: "staging" });
    prompter.close(ASK());
    expect(existsSync(join(runsRoot, "run-1", "approvals", "pending", "ask-act0.json"))).toBe(false);
  });

  it("refuses a second answer to the same question and keeps the first", () => {
    const { projectRoot, runsRoot } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(), Date.now());
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "staging" }, projectRoot });
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "prod" }, projectRoot }),
    ).toThrow(/already answered/);
    expect(prompter.poll(ASK())).toEqual({ env: "staging" });
  });

  /** The answer log of a run: one JSON line per recorded, refused, accepted or rejected answer. */
  const answerLog = (runDir: string): Array<Record<string, unknown>> => {
    const path = join(runDir, "approvals", "answers.log");
    return existsSync(path)
      ? readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  };

  it("logs a refused second answer, and the first answer stands", () => {
    const { projectRoot, runsRoot, runDir } = setupProject();
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(), Date.now());
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "staging" }, projectRoot });
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "prod" }, projectRoot }),
    ).toThrow(/already answered/);
    expect(answerLog(runDir)).toEqual([
      expect.objectContaining({ event: "recorded", activation_id: "ask-act0" }),
      expect.objectContaining({ event: "refused", activation_id: "ask-act0", reason: "already answered" }),
    ]);
  });

  it("logs a decision that poll rejects, and poll returns null for it", () => {
    const { projectRoot, runsRoot, runDir } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(), Date.now());
    mkdirSync(join(runDir, "approvals", "decisions"), { recursive: true });
    writeFileSync(
      join(runDir, "approvals", "decisions", "ask-act0.json"),
      JSON.stringify({ kind: "answer", answer: { env: "qa" }, decided_at: "2026-01-01T00:00:00.000Z" }),
    );
    expect(prompter.poll(ASK())).toBeNull();
    expect(answerLog(runDir)).toEqual([
      expect.objectContaining({ event: "rejected", activation_id: "ask-act0", reason: expect.stringContaining("must be one of") }),
    ]);
  });

  it("logs an accepted answer once, the first time poll returns it", () => {
    const { projectRoot, runsRoot, runDir } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(), Date.now());
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "staging" }, projectRoot });
    expect(prompter.poll(ASK())).toEqual({ env: "staging" });
    expect(prompter.poll(ASK())).toEqual({ env: "staging" });
    expect(answerLog(runDir).filter((line) => line.event === "accepted")).toHaveLength(1);
  });

  it("refuses a plain decision for a human-ask question and writes nothing", () => {
    const { projectRoot, runsRoot, runDir } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(), Date.now());
    expect(() => writeApprovalDecision(runsRoot, "run-1", "ask-act0", "approved", "cli")).toThrow(/use approvals answer/);
    expect(existsSync(join(runDir, "approvals", "decisions", "ask-act0.json"))).toBe(false);
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "staging" }, projectRoot });
    expect(prompter.poll(ASK())).toEqual({ env: "staging" });
  });

  it("keeps the first answer's published file when a second answer is refused", () => {
    const { projectRoot, runsRoot } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(FILE_FIELDS, ["report"]), Date.now());
    const input = { report: "report.txt" };
    writeFileSync(join(projectRoot, "report.txt"), "content A");
    const first = writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input, projectRoot });
    writeFileSync(join(projectRoot, "report.txt"), "content B");
    expect(() => writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input, projectRoot })).toThrow(/already answered/);
    const artifacts = listRunArtifacts(resolveRunDirHandle(runsRoot, "run-1"));
    expect(artifacts.map((artifact) => artifact.sha256)).toEqual([sha256Hex(Buffer.from("content A"))]);
    expect(first.answer).toMatchObject({ report: { sha256: sha256Hex(Buffer.from("content A")) } });
  });

  it("refuses an answer where a stray plain decision sits, and leaves that file in place", () => {
    const { projectRoot, runsRoot, runDir } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(), Date.now());
    mkdirSync(join(runDir, "approvals", "decisions"), { recursive: true });
    const stray = join(runDir, "approvals", "decisions", "ask-act0.json");
    writeFileSync(stray, JSON.stringify({ decision: "approved", decided_at: "2026-01-01T00:00:00Z" }));
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "staging" }, projectRoot }),
    ).toThrow(/already answered/);
    expect(readFileSync(stray, "utf8")).toContain("approved");
    expect(prompter.poll(ASK())).toBeNull();
  });

  it("never unlinks a partly written decision that another writer is still producing", () => {
    const { projectRoot, runsRoot, runDir } = setupProject();
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(), Date.now());
    mkdirSync(join(runDir, "approvals", "decisions"), { recursive: true });
    const partial = join(runDir, "approvals", "decisions", "ask-act0.json");
    writeFileSync(partial, '{"kind":"answer","answer":{"env":"pro');
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "staging" }, projectRoot }),
    ).toThrow(/already answered/);
    expect(readFileSync(partial, "utf8")).toBe('{"kind":"answer","answer":{"env":"pro');
  });

  it("leaves no published copy behind when a later field of the same answer is refused, and a smaller retry lands", () => {
    const { projectRoot, runsRoot } = setupProject();
    const TWO_FILES = [
      { name: "report", type: "filepath" as const, required: true },
      { name: "extra", type: "filepath" as const, required: true },
    ];
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(TWO_FILES, ["report", "extra"]), Date.now());
    writeFileSync(join(projectRoot, "report.bin"), Buffer.alloc(6 * 1024 * 1024, 1));
    writeFileSync(join(projectRoot, "extra.bin"), Buffer.alloc(8 * 1024 * 1024, 2));
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "report.bin", extra: "extra.bin" }, projectRoot }),
    ).toThrow(/exceed the 10485760 byte limit/);
    expect(listRunArtifacts(resolveRunDirHandle(runsRoot, "run-1"))).toEqual([]);

    writeFileSync(join(projectRoot, "small.bin"), Buffer.alloc(2 * 1024 * 1024, 3));
    const record = writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "report.bin", extra: "small.bin" }, projectRoot });
    expect(listRunArtifacts(resolveRunDirHandle(runsRoot, "run-1"))).toHaveLength(2);
    expect(record.answer).toMatchObject({ report: { sha256: sha256Hex(Buffer.alloc(6 * 1024 * 1024, 1)) } });
  });

  it("publishes a file with a trailing dot or a very long name under a bounded name", () => {
    const { projectRoot, runsRoot } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(FILE_FIELDS, ["report"]), Date.now());
    prompter.open({ ...ASK(FILE_FIELDS, ["report"]), activation_id: "ask-act1" }, Date.now());
    writeFileSync(join(projectRoot, "report."), "dotted");
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "report." }, projectRoot });
    const longName = `${"b".repeat(240)}.txt`;
    writeFileSync(join(projectRoot, longName), "long");
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act1", input: { report: longName }, projectRoot });

    const artifacts = listRunArtifacts(resolveRunDirHandle(runsRoot, "run-1"));
    expect(artifacts).toHaveLength(2);
    for (const artifact of artifacts) {
      expect(artifact.name).not.toMatch(/[. ]$/);
      expect(Buffer.byteLength(artifact.name)).toBeLessThanOrEqual(160);
    }
  });

  it("refuses a source named by a path outside the runner's project, even when the answerer's cwd contains it", () => {
    const { projectRoot, runsRoot } = setupProject();
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(FILE_FIELDS), Date.now());
    const elsewhere = mkdtempSync(join(tmpdir(), "omc-answerer-"));
    try {
      writeFileSync(join(elsewhere, "report.pdf"), "pdf");
      expect(() =>
        writeHumanAnswer({
          runsRoot,
          runId: "run-1",
          activationId: "ask-act0",
          input: { report: join(elsewhere, "report.pdf") },
          projectRoot: elsewhere,
        }),
      ).toThrow(/points outside the project and the run directory/);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("accepts a source file whose name starts with two dots", () => {
    const { projectRoot, runsRoot } = setupProject();
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(FILE_FIELDS), Date.now());
    writeFileSync(join(projectRoot, "..notes.txt"), "notes");
    const record = writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "..notes.txt" }, projectRoot });
    expect(record.answer).toMatchObject({ report: { sha256: sha256Hex(Buffer.from("notes")) } });
  });

  it("ignores a decision file that fails validation when polled", () => {
    const { projectRoot, runsRoot, runDir } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(), Date.now());
    mkdirSync(join(runDir, "approvals", "decisions"), { recursive: true });
    writeFileSync(
      join(runDir, "approvals", "decisions", "ask-act0.json"),
      JSON.stringify({ kind: "answer", answer: { env: "qa" }, decided_at: "2026-01-01T00:00:00Z" }),
    );
    expect(prompter.poll(ASK())).toBeNull();
  });

  it("polls an answer whose recorded project root was removed after the answer was given", () => {
    const projectRoot = makeRunsRoot();
    const runsRoot = makeRunsRoot();
    mkdirSync(join(runsRoot, "run-1"), { recursive: true });
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open(ASK(), Date.now());
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { env: "staging" }, projectRoot });
    rmSync(projectRoot, { recursive: true, force: true });
    expect(prompter.poll(ASK())).toEqual({ env: "staging" });
  });

  it("refuses a filepath that escapes the project through .. or a symlink", () => {
    const { projectRoot, runsRoot } = setupProject();
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(FILE_FIELDS), Date.now());
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "../../../../../../../../etc/passwd" }, projectRoot }),
    ).toThrow(/^invalid_request: field report points outside the project and the run directory$/);
    symlinkSync("/etc/passwd", join(projectRoot, "link.txt"));
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "link.txt" }, projectRoot }),
    ).toThrow(/invalid_request: field report points outside/);
  });

  it("publishes a filepath answer so it survives removal of the source file", () => {
    const { projectRoot, runsRoot } = setupProject();
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(FILE_FIELDS, ["report"]), Date.now());
    const bytes = Buffer.alloc(1024, 7);
    writeFileSync(join(projectRoot, "report.bin"), bytes);
    const record = writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "report.bin" }, projectRoot });
    rmSync(join(projectRoot, "report.bin"));

    const artifacts = listRunArtifacts(resolveRunDirHandle(runsRoot, "run-1"));
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ size: 1024, sha256: sha256Hex(bytes) });
    expect(record.answer).toMatchObject({ report: { sha256: sha256Hex(bytes) } });
  });

  it("refuses published files beyond the per-run cap", () => {
    const { projectRoot, runsRoot } = setupProject();
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(FILE_FIELDS, ["report"]), Date.now());
    writeFileSync(join(projectRoot, "big.bin"), Buffer.alloc(PUBLISH_LIMIT_BYTES + 1));
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "big.bin" }, projectRoot }),
    ).toThrow(/exceed the 10485760 byte limit/);
  });

  it("lists and counts a published file whose own name contains .tmp.", () => {
    const { projectRoot, runsRoot } = setupProject();
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(FILE_FIELDS, ["report"]), Date.now());
    const bytes = Buffer.alloc(1024, 3);
    writeFileSync(join(projectRoot, "x.tmp.txt"), bytes);
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "x.tmp.txt" }, projectRoot });

    const artifacts = listRunArtifacts(resolveRunDirHandle(runsRoot, "run-1"));
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ size: 1024, sha256: sha256Hex(bytes) });
  });

  it("lists a published file named like a temp file, so it cannot hide from the cap", () => {
    const { projectRoot, runsRoot } = setupProject();
    createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot }).open(ASK(FILE_FIELDS, ["report"]), Date.now());
    const bytes = Buffer.alloc(64, 4);
    writeFileSync(join(projectRoot, "x.tmp.abcdef123456"), bytes);
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "x.tmp.abcdef123456" }, projectRoot });

    const artifacts = listRunArtifacts(resolveRunDirHandle(runsRoot, "run-1"));
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ size: 64, sha256: sha256Hex(bytes) });
  });

  it("counts a published file named like a temp file against the per-run cap", () => {
    const { projectRoot, runsRoot } = setupProject();
    const prompter = createHumanAskPrompter({ runsRoot, runId: "run-1", projectRoot });
    prompter.open({ ...ASK(FILE_FIELDS, ["report"]), activation_id: "ask-act0" }, Date.now());
    prompter.open({ ...ASK(FILE_FIELDS, ["report"]), activation_id: "ask-act1" }, Date.now());
    writeFileSync(join(projectRoot, "big.tmp.bin"), Buffer.alloc(PUBLISH_LIMIT_BYTES - 100, 1));
    writeFileSync(join(projectRoot, "small.txt"), Buffer.alloc(200, 2));
    writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act0", input: { report: "big.tmp.bin" }, projectRoot });
    expect(() =>
      writeHumanAnswer({ runsRoot, runId: "run-1", activationId: "ask-act1", input: { report: "small.txt" }, projectRoot }),
    ).toThrow(/exceed the 10485760 byte limit/);
  });

  it("parses answer decisions and keeps approval decisions unchanged", () => {
    expect(parseDecisionArtifact('{"kind":"answer","answer":{"env":"prod"}}')).toMatchObject({
      kind: "answer",
      answer: { env: "prod" },
    });
    expect(parseDecisionArtifact('{"kind":"answer","answer":"prod"}')).toBeNull();
    expect(parseDecisionArtifact('{"decision":"approved","decided_by":"alice"}')).toEqual({
      decision: "approved",
      decided_at: expect.any(String),
      decided_by: "alice",
    });
  });
});
