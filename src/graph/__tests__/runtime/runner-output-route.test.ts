/**
 * Output route from the first ROUTE:/SCORE: line of a node result, behind
 * OMC_GRAPH_OUTPUT_ROUTE=on. Switch off keeps the scheduler's route_required path.
 */

import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sealGraphDescriptor } from "../../descriptor.js";
import { runGraph } from "../../runtime/runner.js";
import type { NodeExecutionContext, NodeExecutionOutput, NodeExecutor } from "../../runtime/types.js";
import type { GraphDescriptorInput } from "../../types.js";
import { executableNode, loopDescriptor } from "../fixtures.js";

const SWITCH = "OMC_GRAPH_OUTPUT_ROUTE";
const tempDirs: string[] = [];
let savedSwitch: string | undefined;

beforeEach(() => {
  savedSwitch = process.env[SWITCH];
  delete process.env[SWITCH];
});

afterEach(() => {
  if (savedSwitch === undefined) delete process.env[SWITCH];
  else process.env[SWITCH] = savedSwitch;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeRunsRoot(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "omc-output-route-test-"));
  tempDirs.push(dir);
  return dir;
}

/** `work` answers come from the script, in order; every other node just succeeds. */
class RoutingExecutor implements NodeExecutor {
  readonly kinds = ["agent", "command"] as const;
  readonly calls: string[] = [];
  private workIndex = 0;

  constructor(private readonly workSummaries: readonly string[]) {}

  async execute(context: NodeExecutionContext): Promise<NodeExecutionOutput> {
    this.calls.push(context.node.id);
    const summary =
      context.node.id === "work"
        ? this.workSummaries[Math.min(this.workIndex++, this.workSummaries.length - 1)]
        : `ok:${context.node.id}`;
    return {
      outcome: "succeeded",
      output_summary: summary,
      evidence_refs: [{ kind: "command", ref: `cmd:${context.node.id}` }],
    };
  }
}

async function runLoop(
  runsRoot: string,
  executor: NodeExecutor,
  descriptor: GraphDescriptorInput = loopDescriptor(),
) {
  const sealed = sealGraphDescriptor(descriptor);
  const result = await runGraph(sealed, {
    runsRoot,
    executors: [executor],
    prompter: { prompt: async () => "approved" },
    reporter: { onEvent: () => undefined },
  });
  return { sealed, result };
}

/** The loop descriptor with `work` declared as an agent node (its summary is the whole answer). */
function agentWorkDescriptor(): GraphDescriptorInput {
  const base = loopDescriptor();
  return {
    ...base,
    nodes: base.nodes.map((node) =>
      node.id === "work" ? { ...executableNode("work", "agent"), title: "Work" } : node,
    ),
  };
}

describe("OMC_GRAPH_OUTPUT_ROUTE", () => {
  it("takes the route named on the first stdout line of a command node when the switch is on", async () => {
    process.env[SWITCH] = "on";
    const executor = new RoutingExecutor(["exit 0; stdout tail: ROUTE: success"]);
    const { result } = await runLoop(makeRunsRoot(), executor);
    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toEqual(["start", "work", "term"]);
  });

  it("follows a back edge route and accepts the SCORE: keyword with a markdown prefix", async () => {
    process.env[SWITCH] = "on";
    const executor = new RoutingExecutor([
      "exit 0; stdout tail: **SCORE: retry",
      "exit 0; stdout tail: ROUTE: Success",
    ]);
    const { result } = await runLoop(makeRunsRoot(), executor);
    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toEqual(["start", "work", "work", "term"]);
  });

  it("reads the route of an agent node from the first line of its whole answer", async () => {
    process.env[SWITCH] = "on";
    const executor = new RoutingExecutor(["SCORE: success\nlong reasoning follows"]);
    const { result } = await runLoop(makeRunsRoot(), executor, agentWorkDescriptor());
    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toEqual(["start", "work", "term"]);
  });

  it("ignores the route line when the switch is off", async () => {
    const executor = new RoutingExecutor(["exit 0; stdout tail: ROUTE: success"]);
    await expect(runLoop(makeRunsRoot(), executor)).rejects.toThrow(/requires a declared route/);
    expect(executor.calls).toEqual(["start", "work"]);
  });

  it("never reads a route from the stderr part or from a stdout tail that may have lost its head", async () => {
    process.env[SWITCH] = "on";
    const stderrOnly = new RoutingExecutor(["exit 0; stdout tail: nothing here; stderr tail: ROUTE: success"]);
    await expect(runLoop(makeRunsRoot(), stderrOnly)).rejects.toThrow(/requires a declared route/);
    const longStdout = new RoutingExecutor([`exit 0; stdout tail: ROUTE: success\n${"x".repeat(2000)}`]);
    await expect(runLoop(makeRunsRoot(), longStdout)).rejects.toThrow(/requires a declared route/);
  });

  it("ignores a route name that is not an edge of the node", async () => {
    process.env[SWITCH] = "on";
    const executor = new RoutingExecutor(["exit 0; stdout tail: ROUTE: nowhere"]);
    await expect(runLoop(makeRunsRoot(), executor)).rejects.toThrow(/requires a declared route/);
  });
});
