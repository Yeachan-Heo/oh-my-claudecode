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
      skipped: true,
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

    // Run 2 resumes: `b` is already committed and must not run again, nor be decided again.
    const second = new ScriptedExecutor(okOutput);
    const resumedEvents: unknown[] = [];
    const resumed = await runGraph(sealed, {
      runsRoot,
      executors: [second],
      prompter: noApprovals,
      reporter: { onEvent: (event) => resumedEvents.push(event) },
    });

    expect(resumed.terminal).toBe("succeeded");
    expect(first.calls).toEqual(["a"]);
    expect(second.calls).toEqual(["c", "term"]);
    expect(resumedEvents).not.toContainEqual(expect.objectContaining({ type: "activation_started", node_id: "b" }));
    const bRecords = (await new FileJournal(runsRoot, sealed.run_id).readAll()).filter(
      (record) => record.transition.node_id === "b",
    );
    expect(bRecords).toHaveLength(1);
  });
});

/**
 * a -> b -> term, with b routing to term on "pass" and to alt on "fail", and
 * alt -> term. `b` carries the given when fields.
 */
function routedWhenChain(b: BFields): GraphDescriptorInput {
  return {
    descriptor_version: 1,
    run_id: "run-when-routed-runner",
    revision_id: "rev-when-routed-runner",
    goal: "when runner routed chain",
    nodes: [
      executableNode("a", "command"),
      { ...executableNode("b", "command"), ...b },
      executableNode("alt", "command"),
      executableNode("term", "command"),
    ],
    edges: [
      { id: "e-a-b", kind: "fixed", from: "a", to: "b" },
      { id: "e-b-term", kind: "conditional", from: "b", to: "term", route: "pass" },
      { id: "e-b-alt", kind: "conditional", from: "b", to: "alt", route: "fail" },
      { id: "e-alt-term", kind: "fixed", from: "alt", to: "term" },
    ],
    entry_node_ids: ["a"],
    concurrency_limit: 1,
    terminal_verification_node_id: "term",
  };
}

describe("when conditions on a node with conditional edges", () => {
  it.each([
    ["pass", ["a", "term"]],
    ["fail", ["a", "alt", "term"]],
  ])("a skipped node takes skip_route %s and the run follows it", async (route, calls) => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(
      routedWhenChain({ when: WHEN_A_HAS_NO_EVIDENCE, skip_route: route }),
    );
    const executor = new ScriptedExecutor(okOutput);

    const result = await runGraph(sealed, {
      runsRoot,
      executors: [executor],
      prompter: noApprovals,
    });

    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toEqual(calls);
    const records = await new FileJournal(runsRoot, sealed.run_id).readAll();
    const skipped = records.find((record) => record.transition.node_id === "b");
    expect(skipped?.transition).toMatchObject({
      outcome: "succeeded",
      output_summary: "skipped: when=0",
      route,
      evidence_refs: [],
    });
  });

  it("takes skip_route with OMC_GRAPH_OUTPUT_ROUTE=on without changing the route", async () => {
    const saved = process.env.OMC_GRAPH_OUTPUT_ROUTE;
    process.env.OMC_GRAPH_OUTPUT_ROUTE = "on";
    try {
      const runsRoot = makeRunsRoot();
      const sealed = sealGraphDescriptor(
        routedWhenChain({ when: WHEN_A_HAS_NO_EVIDENCE, skip_route: "pass" }),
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
      expect(skipped?.transition).toMatchObject({ route: "pass" });
    } finally {
      if (saved === undefined) delete process.env.OMC_GRAPH_OUTPUT_ROUTE;
      else process.env.OMC_GRAPH_OUTPUT_ROUTE = saved;
    }
  });

  it("skips with skip_route when OMC_GRAPH_WHEN is unset after the descriptor was sealed", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(
      routedWhenChain({ when: WHEN_A_HAS_NO_EVIDENCE, skip_route: "pass" }),
    );
    delete process.env[SWITCH];
    const executor = new ScriptedExecutor(okOutput);

    const result = await runGraph(sealed, {
      runsRoot,
      executors: [executor],
      prompter: noApprovals,
    });

    expect(result.terminal).toBe("succeeded");
    expect(executor.calls).toEqual(["a", "term"]);
  });

  it("does not run a skipped routed node again on resume, and follows its recorded route", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(
      routedWhenChain({ when: WHEN_A_HAS_NO_EVIDENCE, skip_route: "fail" }),
    );

    // Run 1 stops right after the skipped node `b` commits with route "fail".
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

    // Run 2 resumes without the switch: `b` is replayed from the journal, not run,
    // and the replayed route "fail" leads to `alt`.
    delete process.env[SWITCH];
    const second = new ScriptedExecutor(okOutput);
    const resumedEvents: unknown[] = [];
    const resumed = await runGraph(sealed, {
      runsRoot,
      executors: [second],
      prompter: noApprovals,
      reporter: { onEvent: (event) => resumedEvents.push(event) },
    });

    expect(resumed.terminal).toBe("succeeded");
    expect(first.calls).toEqual(["a"]);
    expect(second.calls).toEqual(["alt", "term"]);
    // `b` is not decided again: no activation starts for it, and its one journal record keeps route "fail".
    expect(resumedEvents).not.toContainEqual(
      expect.objectContaining({ type: "activation_started", node_id: "b" }),
    );
    const bRecords = (await new FileJournal(runsRoot, sealed.run_id).readAll()).filter(
      (record) => record.transition.node_id === "b",
    );
    expect(bRecords).toHaveLength(1);
    expect(bRecords[0]?.transition).toMatchObject({ route: "fail" });
  });
});

/**
 * start fans out to two branches, a and b, that run in parallel and join before
 * term. Branch a reads its ancestor `start`; branch b is its parallel sibling.
 * Run with two slots so that a and b are both in flight.
 */
function forkWhenChain(a: BFields): GraphDescriptorInput {
  return {
    descriptor_version: 1,
    run_id: "run-when-fork-runner",
    revision_id: "rev-when-fork-runner",
    goal: "when runner fork branches",
    nodes: [
      executableNode("start", "command"),
      { ...executableNode("a", "command"), ...a },
      executableNode("b", "command"),
      { id: "join", title: "join", kind: "join", fan_out_node_id: "start", input_branch_ids: ["branch-a", "branch-b"] },
      executableNode("term", "command"),
    ],
    edges: [
      { id: "fan-a", kind: "fan_out", from: "start", to: "a", branch_id: "branch-a", owner_join_id: "join" },
      { id: "fan-b", kind: "fan_out", from: "start", to: "b", branch_id: "branch-b", owner_join_id: "join" },
      { id: "a-to-join", kind: "fixed", from: "a", to: "join" },
      { id: "b-to-join", kind: "fixed", from: "b", to: "join" },
      { id: "join-to-term", kind: "fixed", from: "join", to: "term" },
    ],
    entry_node_ids: ["start"],
    concurrency_limit: 2,
    terminal_verification_node_id: "term",
  };
}

describe("when conditions with parallel branches", () => {
  it("skips a on its ancestor's real result when start has evidence, with two slots", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(
      forkWhenChain({ when: "products.start.hasEvidence == 0" }),
    );
    const executor = new ScriptedExecutor(okOutput);

    const result = await runGraph(sealed, {
      runsRoot,
      executors: [executor],
      prompter: noApprovals,
    });

    expect(result.terminal).toBe("succeeded");
    expect([...executor.calls].sort()).toEqual(["b", "start", "term"]);
    const records = await new FileJournal(runsRoot, sealed.run_id).readAll();
    const skipped = records.find((record) => record.transition.node_id === "a");
    expect(skipped?.transition).toMatchObject({
      outcome: "succeeded",
      output_summary: "skipped: when=0",
      evidence_refs: [],
    });
  });

  it("runs a on its ancestor's real result when start has no evidence, with two slots", async () => {
    const runsRoot = makeRunsRoot();
    const sealed = sealGraphDescriptor(
      forkWhenChain({ when: "products.start.hasEvidence == 0" }),
    );
    const executor = new ScriptedExecutor((nodeId) =>
      nodeId === "start" ? noEvidenceOutput(nodeId) : okOutput(nodeId),
    );

    const result = await runGraph(sealed, {
      runsRoot,
      executors: [executor],
      prompter: noApprovals,
    });

    expect(result.terminal).toBe("succeeded");
    expect([...executor.calls].sort()).toEqual(["a", "b", "start", "term"]);
  });
});

describe("when conditions over human-ask products", () => {
  it("sees a human-ask answer as evidence for a downstream when condition", async () => {
    const savedWaits = process.env.OMC_GRAPH_WAITS;
    process.env.OMC_GRAPH_WAITS = "1";
    try {
      const runsRoot = makeRunsRoot();
      const sealed = sealGraphDescriptor({
        descriptor_version: 1,
        run_id: "run-when-human-ask",
        revision_id: "rev-when-human-ask",
        goal: "when reads a human-ask product",
        nodes: [
          {
            id: "ask",
            kind: "human-ask",
            title: "Ask",
            prompt: "Which environment?",
            fields: [
              { name: "env", type: "enum", required: true, values: ["staging", "prod"] },
            ],
            timeout_ms: 60_000,
          },
          { ...executableNode("deploy", "command"), when: "products.ask.hasEvidence == 1" },
          executableNode("term", "command"),
        ],
        edges: [
          { id: "e-ask-deploy", kind: "fixed", from: "ask", to: "deploy" },
          { id: "e-deploy-term", kind: "fixed", from: "deploy", to: "term" },
        ],
        entry_node_ids: ["ask"],
        concurrency_limit: 1,
        terminal_verification_node_id: "term",
      });
      const executor = new ScriptedExecutor(okOutput);

      const result = await runGraph(sealed, {
        runsRoot,
        executors: [executor],
        prompter: noApprovals,
        askPrompter: {
          open: () => Date.now() + 60_000,
          poll: () => ({ env: "staging" }),
          close: () => undefined,
        },
      });

      expect(result.terminal).toBe("succeeded");
      expect(executor.calls).toContain("deploy");
    } finally {
      if (savedWaits === undefined) delete process.env.OMC_GRAPH_WAITS;
      else process.env.OMC_GRAPH_WAITS = savedWaits;
    }
  });
});
