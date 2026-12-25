import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sealGraphDescriptor } from "../descriptor.js";
import {
  applyGateResult,
  initializeGraphProjection,
  listReadyGateActivations,
} from "../scheduler.js";
import type { GraphDescriptorInput, SealedGraphDescriptor } from "../types.js";
import { executableNode } from "./fixtures.js";

/**
 * Gate graph: `wait` is a gate; a fixed edge leads to `next`, and when
 * `withRecover`, a conditional edge with route `gate_failed` leads to `recover`.
 */
function gateDescriptor(
  options: { gate?: Record<string, unknown>; withRecover?: boolean; extra?: Record<string, unknown> } = {},
): GraphDescriptorInput {
  const withRecover = options.withRecover ?? true;
  const gate: Record<string, unknown> = options.gate ?? { type: "timer", wait_ms: 3_600_000 };
  const waitNode = {
    id: "wait",
    kind: "gate" as const,
    title: "Wait",
    gate,
    ...options.extra,
  };
  const nodes: GraphDescriptorInput["nodes"] = [
    waitNode as unknown as GraphDescriptorInput["nodes"][number],
    executableNode("next", "command"),
    executableNode("term", "command"),
    ...(withRecover ? [executableNode("recover", "command")] : []),
  ];
  const edges: GraphDescriptorInput["edges"] = [
    { id: "e-wait-next", kind: "fixed", from: "wait", to: "next" },
    { id: "e-next-term", kind: "fixed", from: "next", to: "term" },
    ...(withRecover
      ? [
          { id: "e-wait-recover", kind: "conditional" as const, from: "wait", to: "recover", route: "gate_failed" },
          { id: "e-recover-term", kind: "fixed" as const, from: "recover", to: "term" },
        ]
      : []),
  ];
  return {
    descriptor_version: 1,
    run_id: "run-gate-node",
    revision_id: "rev-gate-node",
    goal: "Verify gate routing",
    nodes,
    edges,
    entry_node_ids: ["wait"],
    concurrency_limit: 2,
    terminal_verification_node_id: "term",
  };
}

let previousWaits: string | undefined;

beforeEach(() => {
  previousWaits = process.env.OMC_GRAPH_WAITS;
  process.env.OMC_GRAPH_WAITS = "1";
});

afterEach(() => {
  if (previousWaits === undefined) delete process.env.OMC_GRAPH_WAITS;
  else process.env.OMC_GRAPH_WAITS = previousWaits;
});

function setup(options: Parameters<typeof gateDescriptor>[0] = {}): {
  sealed: SealedGraphDescriptor;
  projection: ReturnType<typeof initializeGraphProjection>;
} {
  const sealed = sealGraphDescriptor(gateDescriptor(options));
  const projection = initializeGraphProjection(sealed, { wait: "wait-act0" });
  return { sealed, projection };
}

describe("gate node descriptor", () => {
  it("rejects a gate descriptor unless OMC_GRAPH_WAITS=1", () => {
    delete process.env.OMC_GRAPH_WAITS;
    expect(() => sealGraphDescriptor(gateDescriptor())).toThrow(/gate nodes require OMC_GRAPH_WAITS=1/);
  });

  it("fills the defaults: timeout 7 days, poll every 30 s, no escalation", () => {
    const sealed = sealGraphDescriptor(gateDescriptor());
    expect(sealed.nodes.find((node) => node.id === "wait")).toMatchObject({
      kind: "gate",
      timeout_ms: 604_800_000,
      poll_interval_ms: 30_000,
      escalate: false,
    });
  });

  it("rejects a poll interval below 5 s", () => {
    expect(() => sealGraphDescriptor(gateDescriptor({ extra: { poll_interval_ms: 4_999 } }))).toThrow();
  });

  it("rejects a gh_run gate whose run id is not a number", () => {
    expect(() => sealGraphDescriptor(gateDescriptor({ gate: { type: "gh_run", run_id: "abc" } }))).toThrow();
  });

  it("rejects a repository argument that starts with a dash", () => {
    expect(() =>
      sealGraphDescriptor(gateDescriptor({ gate: { type: "gh_pr", number: 7, repo: "-x/y" } })),
    ).toThrow();
  });

  it("accepts a gh_pr gate with a valid repository", () => {
    expect(() =>
      sealGraphDescriptor(gateDescriptor({ gate: { type: "gh_pr", number: 7, repo: "acme/tool" } })),
    ).not.toThrow();
  });

  it("rejects a gate whose fixed edge enters a join (a gate result would skip the join's branch accounting)", () => {
    const input = gateDescriptor();
    const nodes = [...input.nodes, { id: "join", kind: "join", title: "Join", fan_out_node_id: "wait", input_branch_ids: ["next", "recover"] } as unknown as GraphDescriptorInput["nodes"][number]];
    const edges = input.edges.map((edge) => (edge.id === "e-wait-next" ? { ...edge, to: "join" } : edge));
    expect(() => sealGraphDescriptor({ ...input, nodes, edges })).toThrow(/gate node wait must not point at join join/);
  });

  it("rejects a gate with two fixed outgoing edges", () => {
    const input = gateDescriptor();
    const edges = [
      ...input.edges,
      { id: "e-wait-recover-fixed", kind: "fixed" as const, from: "wait", to: "recover" },
    ];
    expect(() => sealGraphDescriptor({ ...input, edges })).toThrow(
      /gate node wait must have exactly one fixed outgoing edge and at most one conditional edge with route gate_failed/,
    );
  });
});

/** Runs the code and returns the `code` of the scheduler error it throws. */
function schedulerCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe("applyGateResult", () => {
  it("satisfied follows the fixed edge and creates the next activation", () => {
    const { sealed, projection } = setup();
    const applied = applyGateResult(sealed, projection, {
      activation_id: "wait-act0",
      transition_id: "t-gate-1",
      outcome: "satisfied",
      identities: { next_activation_ids: { "e-wait-next": "next-act0" } },
    });
    expect(applied.transition).toMatchObject({
      outcome: "gated",
      gate_outcome: "satisfied",
      selected_edge_ids: ["e-wait-next"],
      created_activation_ids: ["next-act0"],
    });
    expect(applied.projection.activations["wait-act0"]?.status).toBe("completed");
    expect(applied.projection.activations["next-act0"]?.status).toBe("ready");
  });

  it("failed follows the gate_failed edge when the node has one", () => {
    const { sealed, projection } = setup();
    const applied = applyGateResult(sealed, projection, {
      activation_id: "wait-act0",
      transition_id: "t-gate-1",
      outcome: "failed",
      identities: { next_activation_ids: { "e-wait-recover": "recover-act0" } },
    });
    expect(applied.transition).toMatchObject({
      outcome: "gated",
      gate_outcome: "failed",
      selected_edge_ids: ["e-wait-recover"],
      created_activation_ids: ["recover-act0"],
    });
  });

  it("failed without a gate_failed edge fails the activation and creates nothing", () => {
    const { sealed, projection } = setup({ withRecover: false });
    const applied = applyGateResult(sealed, projection, {
      activation_id: "wait-act0",
      transition_id: "t-gate-1",
      outcome: "failed",
    });
    expect(applied.transition).toMatchObject({
      outcome: "gated",
      gate_outcome: "failed",
      selected_edge_ids: [],
      created_activation_ids: [],
    });
    expect(applied.projection.activations["wait-act0"]?.status).toBe("failed");
  });

  it("returns the recorded transition for a replayed identical request", () => {
    const { sealed, projection } = setup();
    const input = {
      activation_id: "wait-act0",
      transition_id: "t-gate-1",
      outcome: "satisfied" as const,
      identities: { next_activation_ids: { "e-wait-next": "next-act0" } },
    };
    const first = applyGateResult(sealed, projection, input);
    const replayed = applyGateResult(sealed, first.projection, input);
    expect(replayed.replayed).toBe(true);
    expect(replayed.transition).toEqual(first.transition);
  });

  it("refuses an outcome for an activation that does not exist", () => {
    const { sealed, projection } = setup();
    const code = schedulerCode(() =>
      applyGateResult(sealed, projection, {
        activation_id: "missing-act",
        transition_id: "t-gate-1",
        outcome: "satisfied",
      }),
    );
    expect(code).toBe("activation_not_found");
  });

  it("refuses an outcome that is neither satisfied, failed nor expired", () => {
    const { sealed, projection } = setup();
    for (const outcome of ["open", undefined]) {
      const code = schedulerCode(() =>
        applyGateResult(sealed, projection, {
          activation_id: "wait-act0",
          transition_id: "t-gate-1",
          outcome: outcome as never,
          identities: { next_activation_ids: { "e-wait-next": "next-act0" } },
        }),
      );
      expect(code).toBe("invalid_input");
    }
  });

  it("refuses an outcome that is not satisfied, failed nor expired even without a gate_failed edge", () => {
    const { sealed, projection } = setup({ withRecover: false });
    const code = schedulerCode(() =>
      applyGateResult(sealed, projection, {
        activation_id: "wait-act0",
        transition_id: "t-gate-1",
        outcome: "open" as never,
      }),
    );
    expect(code).toBe("invalid_input");
  });

  it("refuses an outcome for a ready activation of a node that is not a gate", () => {
    const { sealed, projection } = setup();
    const afterSatisfied = applyGateResult(sealed, projection, {
      activation_id: "wait-act0",
      transition_id: "t-gate-1",
      outcome: "satisfied",
      identities: { next_activation_ids: { "e-wait-next": "next-act0" } },
    });
    const code = schedulerCode(() =>
      applyGateResult(sealed, afterSatisfied.projection, {
        activation_id: "next-act0",
        transition_id: "t-gate-2",
        outcome: "satisfied",
      }),
    );
    expect(code).toBe("unsupported_node_kind");
  });
});

describe("listReadyGateActivations", () => {
  it("lists the ready gate activation and nothing else", () => {
    const { sealed, projection } = setup();
    expect(listReadyGateActivations(sealed, projection).map((activation) => activation.activation_id)).toEqual([
      "wait-act0",
    ]);
  });

  it("throws descriptor_mismatch when the projection belongs to another descriptor", () => {
    const { projection } = setup();
    const other = sealGraphDescriptor({ ...gateDescriptor(), goal: "Another goal" });
    expect(schedulerCode(() => listReadyGateActivations(other, projection))).toBe("descriptor_mismatch");
  });

  it("throws invalid_input when the projection descriptor hash is malformed", () => {
    const { sealed, projection } = setup();
    expect(
      schedulerCode(() => listReadyGateActivations(sealed, { ...projection, descriptor_hash: "not-a-hash" })),
    ).toBe("invalid_input");
  });
});
