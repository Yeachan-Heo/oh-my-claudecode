/**
 * Runner behavior of `when` conditions (OMC_GRAPH_WHEN=1): the skip transition,
 * the run path, an unreadable journal, and resume after an interruption.
 */

import {
  appendFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sealGraphDescriptor } from "../../descriptor.js";
import { runGraph } from "../../runtime/runner.js";
import { FileJournal } from "../../runtime/journal.js";
import type {
  NodeExecutionContext,
  NodeExecutionOutput,
  NodeExecutor,
  ProgressReporter,
  RuntimeProgressEvent,
} from "../../runtime/types.js";
import type { GraphCommandNode, GraphDescriptorInput } from "../../types.js";
import { executableNode } from "../fixtures.js";

type BFields = Partial<
  Pick<GraphCommandNode, "when" | "on_unavailable" | "skip_route">
>;

const SWITCH = "OMC_GRAPH_WHEN";
const savedSwitch = process.env[SWITCH];
const tempDirs: string[] = [];

/** Run only when a has no evidence: `b` is skipped once `a` has a product. */
const WHEN_A_HAS_NO_EVIDENCE = "products.a.hasEvidence == 0";

beforeEach(() => {
  process.env[SWITCH] = "1";
});

afterEach(() => {
  if (savedSwitch === undefined) {
    delete process.env[SWITCH];
  } else {
    process.env[SWITCH] = savedSwitch;
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeRunsRoot(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "omc-when-runner-"));
  tempDirs.push(dir);
  return dir;
}

function okOutput(nodeId: string): NodeExecutionOutput {
  return {
    outcome: "succeeded",
    output_summary: `ok:${nodeId}`,
    evidence_refs: [{ kind: "command", ref: `cmd:${nodeId}` }],
  };
}

function noEvidenceOutput(nodeId: string): NodeExecutionOutput {
  return {
    outcome: "succeeded",
    output_summary: `ok:${nodeId}`,
    evidence_refs: [],
  };
}

/** Executor that records which nodes it ran. */
class ScriptedExecutor implements NodeExecutor {
  readonly kinds = ["agent", "command"] as const;
  readonly calls: string[] = [];

  constructor(
    private readonly behavior: (
      nodeId: string,
    ) => Promise<NodeExecutionOutput> | NodeExecutionOutput,
  ) {}

  async execute(context: NodeExecutionContext): Promise<NodeExecutionOutput> {
    this.calls.push(context.node.id);
    return this.behavior(context.node.id);
  }
}

const noApprovals = { prompt: async () => "approved" as const };

/** a -> b -> term; `b` carries the given when fields. */
function whenChain(b: BFields): GraphDescriptorInput {
  return {
    descriptor_version: 1,
    run_id: "run-when-runner",
    revision_id: "rev-when-runner",
    goal: "when runner chain",
    nodes: [
      executableNode("a", "command"),
      { ...executableNode("b", "command"), ...b },
      executableNode("term", "command"),
    ],
    edges: [
      { id: "e-a-b", kind: "fixed", from: "a", to: "b" },
      { id: "e-b-term", kind: "fixed", from: "b", to: "term" },
    ],
    entry_node_ids: ["a"],
    concurrency_limit: 1,
    terminal_verification_node_id: "term",
  };
}

/**
 * Collects events; once node `nodeId` reports its result, appends a line that
 * is not a journal record (the journal then fails to parse for later reads).
 */
function corruptJournalOnResult(
  journalPath: string,
  nodeId: string,
): { reporter: ProgressReporter; events: RuntimeProgressEvent[] } {
  const events: RuntimeProgressEvent[] = [];
  const reporter: ProgressReporter = {
    onEvent: (event) => {
      events.push(event);
      if (event.type === "node_result" && event.node_id === nodeId) {
        appendFileSync(journalPath, "not a journal record\n");
      }
    },
  };
  return { reporter, events };
}

describe("when conditions at run time", () => {
  it("skips b with a succeeded transition when a has evidence", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(
      whenChain({ when: WHEN_A_HAS_NO_EVIDENCE }),
    );
    const executor = new ScriptedExecutor(okOutput);

    const result = await runGraph(sealed, {
      runsRoot,
      executors: [executor],
      prompter: noApprovals,
    });

    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toEqual(["a", "term"]);
    const records = await new FileJournal(runsRoot, sealed.run_id).readAll();
    const skipped = records.find((record) => record.transition.node_id === "b");
    expect(skipped?.transition).toMatchObject({
      outcome: "succeeded",
      output_summary: "skipped: when=0",
      evidence_refs: [],
    });
  });

  it("runs b when a has no evidence", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(
      whenChain({ when: WHEN_A_HAS_NO_EVIDENCE }),
    );
    const executor = new ScriptedExecutor((nodeId) =>
      nodeId === "a" ? noEvidenceOutput(nodeId) : okOutput(nodeId),
    );

    const result = await runGraph(sealed, {
      runsRoot,
      executors: [executor],
      prompter: noApprovals,
    });

    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toEqual(["a", "b", "term"]);
  });

  it("runs b when its journal cannot be read and on_unavailable is run", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(
      whenChain({ when: WHEN_A_HAS_NO_EVIDENCE, on_unavailable: "run" }),
    );
    const journalPath = join(runsRoot, sealed.run_id, "journal.jsonl");
    const { reporter, events } = corruptJournalOnResult(journalPath, "a");
    const executor = new ScriptedExecutor(okOutput);

    const result = await runGraph(sealed, {
      runsRoot,
      executors: [executor],
      prompter: noApprovals,
      reporter,
    });

    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toEqual(["a", "b", "term"]);
    expect(events).toContainEqual({
      type: "activation_started",
      node_id: "b",
      attempt_no: 1,
      when: "unavailable",
    });
  });

  it("skips b when its journal cannot be read and on_unavailable is skip", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(
      whenChain({ when: WHEN_A_HAS_NO_EVIDENCE, on_unavailable: "skip" }),
    );
    const journalPath = join(runsRoot, sealed.run_id, "journal.jsonl");
    const { reporter, events } = corruptJournalOnResult(journalPath, "a");
    const executor = new ScriptedExecutor(okOutput);

    const result = await runGraph(sealed, {
      runsRoot,
      executors: [executor],
      prompter: noApprovals,
      reporter,
    });

    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toEqual(["a", "term"]);
    expect(events).toContainEqual({
      type: "activation_started",
      node_id: "b",
      attempt_no: 1,
      when: "unavailable",
    });
  });

  it("does not run a skipped node again when the run resumes", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor({
      descriptor_version: 1,
      run_id: "run-when-resume",
      revision_id: "rev-when-resume",
      goal: "resume after a skipped node",
      nodes: [
        executableNode("a", "command"),
        {
          ...executableNode("b", "command"),
          when: WHEN_A_HAS_NO_EVIDENCE,
        },
        executableNode("c", "command"),
        executableNode("term", "command"),
      ],
      edges: [
        { id: "e-a-b", kind: "fixed", from: "a", to: "b" },
        { id: "e-b-c", kind: "fixed", from: "b", to: "c" },
        { id: "e-c-term", kind: "fixed", from: "c", to: "term" },
      ],
      entry_node_ids: ["a"],
      concurrency_limit: 1,
      terminal_verification_node_id: "term",
    });

    // Run 1 stops right after the skipped node `b` commits.
    const interrupted = new AbortController();
    const first = new ScriptedExecutor(okOutput);
    await expect(
      runGraph(sealed, {
        runsRoot,
        executors: [first],
        prompter: noApprovals,
        signal: interrupted.signal,
        reporter: {
          onEvent: (event) => {
            if (event.type === "node_result" && event.node_id === "b") {
              interrupted.abort();
            }
          },
        },
      }),
    ).rejects.toThrow(/aborted/);
    rmSync(join(runsRoot, sealed.run_id, "owner.lock"), { force: true });

    // Run 2 resumes: `b` is already committed and must not run again.
    const second = new ScriptedExecutor(okOutput);
    const resumed = await runGraph(sealed, {
      runsRoot,
      executors: [second],
      prompter: noApprovals,
    });

    expect(resumed.terminal).toBe("succeeded");
    expect(first.calls).toEqual(["a"]);
    expect(second.calls).toEqual(["c", "term"]);
  });
});
