/**
 * readRunOutput: the output of a finished run, read from its journal (the output_summary of the last succeeded node).
 */

import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";

import { sealGraphDescriptor } from "../../descriptor.js";
import { runGraph } from "../../runtime/runner.js";
import { RunOutputError, readRunOutput } from "../../runtime/run-output.js";
import type { NodeExecutionContext, NodeExecutionOutput, NodeExecutor } from "../../runtime/types.js";
import type { GraphDescriptorInput } from "../../types.js";
import { executableNode } from "../fixtures.js";

const tempDirs: string[] = [];

function makeRunsRoot(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "omc-run-output-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

/** Answers every node with its id; the terminal node answers with the final text, or nothing when it is silent. */
class FinalAnswerExecutor implements NodeExecutor {
  readonly kinds = ["agent", "command"] as const;

  constructor(private readonly silentNode: string | undefined = undefined) {}

  async execute(context: NodeExecutionContext): Promise<NodeExecutionOutput> {
    const evidence = [{ kind: "command" as const, ref: `cmd:${context.node.id}` }];
    if (context.node.id === this.silentNode) return { outcome: "succeeded", evidence_refs: evidence };
    const summary = context.node.id === "term" ? "final answer" : `ok:${context.node.id}`;
    return { outcome: "succeeded", output_summary: summary, evidence_refs: evidence };
  }
}

function chainDescriptor(runId: string): GraphDescriptorInput {
  return {
    descriptor_version: 1,
    run_id: runId,
    revision_id: `rev-${runId}`,
    goal: "answer the question",
    nodes: [executableNode("a", "command"), executableNode("term", "agent")],
    edges: [{ id: "e-a-term", kind: "fixed", from: "a", to: "term" }],
    entry_node_ids: ["a"],
    concurrency_limit: 1,
    terminal_verification_node_id: "term",
  };
}

describe("readRunOutput (run output from the journal)", () => {
  it("returns the output of the last succeeded node once the run has succeeded", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(chainDescriptor("run-output-ok"));

    const result = await runGraph(sealed, {
      runsRoot,
      executors: [new FinalAnswerExecutor()],
      prompter: { prompt: async () => "denied" },
    });

    expect(result.terminal).toBe("succeeded");
    expect(readRunOutput({ runsRoot, runId: "run-output-ok" })).toBe("final answer");
  });

  it("returns no output when the terminal node recorded none, even though an earlier node did", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(chainDescriptor("run-output-silent"));

    const result = await runGraph(sealed, {
      runsRoot,
      executors: [new FinalAnswerExecutor("term")],
      prompter: { prompt: async () => "denied" },
    });

    expect(result.terminal).toBe("succeeded");
    expect(readRunOutput({ runsRoot, runId: "run-output-silent", nodeId: "term" })).toBeUndefined();
  });

  it("refuses a run whose journal is not readable", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(chainDescriptor("run-output-corrupt"));
    await runGraph(sealed, {
      runsRoot,
      executors: [new FinalAnswerExecutor()],
      prompter: { prompt: async () => "denied" },
    });
    writeFileSync(join(runsRoot, "run-output-corrupt", "journal.jsonl"), "not a journal record\n");

    expect(() => readRunOutput({ runsRoot, runId: "run-output-corrupt" })).toThrow(RunOutputError);
  });

  it("refuses a run that has no directory and creates nothing", () => {
    const runsRoot = makeRunsRoot();

    expect(() => readRunOutput({ runsRoot, runId: "run-missing" })).toThrow(/run-missing/);
    expect(existsSync(join(runsRoot, "run-missing"))).toBe(false);
  });

  it("refuses a value that is not a run id", () => {
    expect(() => readRunOutput({ runsRoot: makeRunsRoot(), runId: "../escape" })).toThrow(/invalid run_id/);
  });
});
