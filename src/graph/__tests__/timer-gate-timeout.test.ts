import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sealGraphDescriptor } from "../descriptor.js";
import type { GraphDescriptorInput } from "../types.js";
import { executableNode } from "./fixtures.js";

const DAY_MS = 86_400_000;

/** `wait` (timer gate) -> `next` -> `term`; the gate node omits timeout_ms unless one is given. */
function timerGraph(waitMs: number, timeoutMs?: number): GraphDescriptorInput {
  return {
    descriptor_version: 1,
    run_id: "run-timer-timeout",
    revision_id: "rev-timer-timeout",
    goal: "Timer gate timeouts",
    nodes: [
      {
        id: "wait",
        kind: "gate",
        title: "Wait",
        gate: { type: "timer", wait_ms: waitMs },
        ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
        poll_interval_ms: 30_000,
        escalate: false,
      } as unknown as GraphDescriptorInput["nodes"][number],
      executableNode("next", "command"),
      executableNode("term", "command"),
    ],
    edges: [
      { id: "e-wait-next", kind: "fixed", from: "wait", to: "next" },
      { id: "e-next-term", kind: "fixed", from: "next", to: "term" },
    ],
    entry_node_ids: ["wait"],
    concurrency_limit: 1,
    terminal_verification_node_id: "term",
  };
}

function gateTimeout(sealed: ReturnType<typeof sealGraphDescriptor>): number | undefined {
  const node = sealed.nodes.find((candidate) => candidate.id === "wait");
  return node?.kind === "gate" ? node.timeout_ms : undefined;
}

beforeEach(() => {
  process.env.OMC_GRAPH_WAITS = "1";
});

afterEach(() => {
  delete process.env.OMC_GRAPH_WAITS;
});

describe("timer gate timeout validation", () => {
  it("rejects an explicit timeout_ms shorter than the wait", () => {
    expect(() => sealGraphDescriptor(timerGraph(10 * DAY_MS, DAY_MS))).toThrow(/timer wait_ms/);
  });

  it("defaults the timeout to the wait when the wait is longer than the default week", () => {
    expect(gateTimeout(sealGraphDescriptor(timerGraph(10 * DAY_MS)))).toBe(10 * DAY_MS);
  });

  it("keeps the default week as the timeout for a shorter wait", () => {
    expect(gateTimeout(sealGraphDescriptor(timerGraph(DAY_MS)))).toBe(7 * DAY_MS);
  });
});
