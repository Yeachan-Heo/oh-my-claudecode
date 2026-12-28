import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";

import { sealGraphDescriptor } from "../../descriptor.js";
import { runGraph } from "../../runtime/runner.js";
import { EXIT_CODES } from "../../runtime/types.js";
import type {
  GatePrompter,
  NodeExecutionContext,
  NodeExecutionOutput,
  NodeExecutor,
} from "../../runtime/types.js";
import type { GateOutcome, GraphDescriptorInput } from "../../types.js";
import { executableNode } from "../fixtures.js";

const tempDirs: string[] = [];

function makeRunsRoot(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "omc-gate-runner-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  delete process.env.OMC_GRAPH_WAITS;
});

/** The interrupted process is gone: its lock stays behind with the pid of a dead process and an old mtime, as a crash leaves it. */
function leaveLockOfDeadProcess(runsRoot: string): void {
  const lockPath = join(runsRoot, "run-gate-runner", "owner.lock");
  const payload = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
  const exited = spawnSync(process.execPath, ["-e", ""]);
  writeFileSync(lockPath, JSON.stringify({ ...payload, pid: exited.pid }));
  const past = new Date(Date.now() - 60 * 60_000);
  utimesSync(lockPath, past, past);
}

/** `wait` (gate) -> `next` -> `term`; `recover` (conditional route gate_failed) -> `term` when `withRecover`. */
function gateGraph(withRecover: boolean): GraphDescriptorInput {
  return {
    descriptor_version: 1,
    run_id: "run-gate-runner",
    revision_id: "rev-gate-runner",
    goal: "Gate routing",
    nodes: [
      {
        id: "wait",
        kind: "gate",
        title: "Wait",
        gate: { type: "timer", wait_ms: 3_600_000 },
        timeout_ms: 604_800_000,
        poll_interval_ms: 30_000,
        escalate: false,
      } as unknown as GraphDescriptorInput["nodes"][number],
      executableNode("next", "command"),
      executableNode("term", "command"),
      ...(withRecover ? [executableNode("recover", "command")] : []),
    ],
    edges: [
      { id: "e-wait-next", kind: "fixed", from: "wait", to: "next" },
      { id: "e-next-term", kind: "fixed", from: "next", to: "term" },
      ...(withRecover
        ? [
            { id: "e-wait-recover", kind: "conditional" as const, from: "wait", to: "recover", route: "gate_failed" },
            { id: "e-recover-term", kind: "fixed" as const, from: "recover", to: "term" },
          ]
        : []),
    ],
    entry_node_ids: ["wait"],
    concurrency_limit: 1,
    terminal_verification_node_id: "term",
  };
}

/** Command executor that records the nodes it runs and always succeeds. */
class RecordingExecutor implements NodeExecutor {
  readonly kinds = ["agent", "command"] as const;
  readonly calls: string[] = [];

  async execute(context: NodeExecutionContext): Promise<NodeExecutionOutput> {
    this.calls.push(context.node.id);
    return {
      outcome: "succeeded",
      output_summary: `ok:${context.node.id}`,
      evidence_refs: [{ kind: "command", ref: `cmd:${context.node.id}` }],
    };
  }
}

/** Gate prompter answering the scripted outcomes in order; the last one repeats, null means still open. */
function scriptedGate(outcomes: (GateOutcome | null)[]): GatePrompter {
  let index = 0;
  return {
    open: () => undefined,
    close: () => undefined,
    poll: () => {
      const outcome = outcomes[Math.min(index, outcomes.length - 1)] ?? null;
      index += 1;
      return outcome;
    },
  };
}

function options(runsRoot: string, executor: RecordingExecutor, gatePrompter: GatePrompter, suspend = false) {
  return {
    runsRoot,
    executors: [executor],
    prompter: { prompt: async () => "approved" as const },
    gatePrompter,
    gatePollIntervalMs: 1,
    suspendWhenBlocked: suspend,
    reporter: { onEvent: () => undefined },
  };
}

describe("runGraph with a gate node", () => {
  it("resumes a gate wait interrupted before any step committed, without suspension", async () => {
    process.env.OMC_GRAPH_WAITS = "1";
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(gateGraph(false));
    const controller = new AbortController();
    let polls = 0;
    const interrupted: GatePrompter = {
      open: () => undefined,
      close: () => undefined,
      poll: () => {
        polls += 1;
        if (polls === 3) controller.abort();
        return null;
      },
    };
    await expect(
      runGraph(sealed, { ...options(runsRoot, new RecordingExecutor(), interrupted), signal: controller.signal }),
    ).rejects.toThrow("graph run aborted");
    leaveLockOfDeadProcess(runsRoot);
    const executor = new RecordingExecutor();
    const result = await runGraph(sealed, options(runsRoot, executor, scriptedGate(["satisfied"])));
    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toContain("next");
  });

  it("runs the next node only after the gate is satisfied", async () => {
    process.env.OMC_GRAPH_WAITS = "1";
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(gateGraph(true));
    const executor = new RecordingExecutor();
    const result = await runGraph(sealed, options(runsRoot, executor, scriptedGate([null, null, "satisfied"])));
    expect(result.terminal).toBe("succeeded");
    expect(executor.calls.filter((id) => id === "next")).toHaveLength(1);
    expect(executor.calls).not.toContain("recover");
  });

  it("follows the gate_failed edge when the gate fails", async () => {
    process.env.OMC_GRAPH_WAITS = "1";
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(gateGraph(true));
    const executor = new RecordingExecutor();
    const result = await runGraph(sealed, options(runsRoot, executor, scriptedGate(["failed"])));
    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toContain("recover");
    expect(executor.calls).not.toContain("next");
  });

  it("follows the gate_failed edge when the gate expires", async () => {
    process.env.OMC_GRAPH_WAITS = "1";
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(gateGraph(true));
    const executor = new RecordingExecutor();
    await runGraph(sealed, options(runsRoot, executor, scriptedGate(["expired"])));
    expect(executor.calls).toContain("recover");
  });

  it("fails the run when a gate fails and the node has no gate_failed edge", async () => {
    process.env.OMC_GRAPH_WAITS = "1";
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(gateGraph(false));
    const executor = new RecordingExecutor();
    const result = await runGraph(sealed, options(runsRoot, executor, scriptedGate(["failed"])));
    expect(result.terminal).toBe("failed");
    expect(result.exit_code).toBe(EXIT_CODES.FAILED_TERMINAL);
    expect(executor.calls).not.toContain("next");
  });

  it("suspends while the gate is open and resumes from the journal once it is satisfied", async () => {
    process.env.OMC_GRAPH_WAITS = "1";
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(gateGraph(true));
    const first = new RecordingExecutor();
    const suspended = await runGraph(sealed, options(runsRoot, first, scriptedGate([null]), true));
    expect(suspended.terminal).toBe("suspended");
    expect(suspended.exit_code).toBe(EXIT_CODES.SUSPENDED);
    expect(first.calls).not.toContain("next");

    const second = new RecordingExecutor();
    const resumed = await runGraph(sealed, options(runsRoot, second, scriptedGate(["satisfied"]), true));
    expect(resumed.terminal).toBe("succeeded");
    expect(second.calls.filter((id) => id === "next")).toHaveLength(1);
  });
});
