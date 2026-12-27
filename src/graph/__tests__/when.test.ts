/**
 * `when` conditions on graph nodes: the expression parser and evaluator, and the
 * descriptor checks that sit behind OMC_GRAPH_WHEN=1.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";

import {
  isGraphDescriptor,
  parseSealedGraphDescriptor,
  sealGraphDescriptor,
  verifyDescriptorHash,
} from "../descriptor.js";
import { evaluateWhen, parseWhenExpression } from "../when.js";
import type { ProductLookup } from "../when.js";
import type { GraphCommandNode, GraphDescriptorInput } from "../types.js";
import { executableNode, forkJoinDescriptor } from "./fixtures.js";

type NodeWhenFields = Partial<
  Pick<GraphCommandNode, "when" | "on_unavailable" | "skip_route">
>;
type Known = 0 | 1 | "unavailable";

/** Hash of the back-edge fixture, computed before the when fields existed. */
const BACK_EDGE_HASH =
  "02935b657d64d713331f76ea33330443039cadc33e0f047a0fd4e953d8b99645";

const SWITCH = "OMC_GRAPH_WHEN";
const savedSwitch = process.env[SWITCH];

function setSwitch(value: string | undefined): void {
  if (value === undefined) {
    delete process.env[SWITCH];
  } else {
    process.env[SWITCH] = value;
  }
}

afterEach(() => {
  setSwitch(savedSwitch);
});

/** Lookup over `<nodeId>.<field>` keys; a key left out reads as 0. */
function lookupOf(values: Readonly<Record<string, Known>>): ProductLookup {
  return (nodeId, field) => values[`${nodeId}.${field}`] ?? 0;
}

/** a -> b -> term; `b` carries the given when fields. */
function chainWith(b: NodeWhenFields): GraphDescriptorInput {
  return {
    descriptor_version: 1,
    run_id: "run-when-chain",
    revision_id: "rev-when-chain",
    goal: "product presence chain",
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

/** a -> b, where b routes to term (pass) or alt (fail); alt -> term. */
function routedWith(b: NodeWhenFields): GraphDescriptorInput {
  return {
    descriptor_version: 1,
    run_id: "run-when-routed",
    revision_id: "rev-when-routed",
    goal: "product presence routes",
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

describe("parseWhenExpression and evaluateWhen", () => {
  const known = lookupOf({
    "a.hasEvidence": 1,
    "a.hasSummary": 0,
    "a.hasRoute": 0,
  });

  it.each([
    ["products.a.hasEvidence == 1", 1],
    ["products.a.hasEvidence == 0", 0],
    ["products.a.hasEvidence != 1", 0],
    ["products.a.hasSummary == 0 && products.a.hasEvidence == 1", 1],
    ["products.a.hasSummary == 1 || products.a.hasEvidence == 1", 1],
    ["!(products.a.hasSummary == 1)", 1],
    ["(products.a.hasSummary == 1 || products.a.hasRoute == 0) && 1", 1],
    ["products.a.hasSummary == 0 && 0", 0],
    ["!products.a.hasEvidence", 0],
  ])("evaluates %j to %s", (text, expected) => {
    expect(evaluateWhen(parseWhenExpression(text), known)).toBe(expected);
  });

  it("keeps unavailable unless a decided operand settles the result", () => {
    const lookup = lookupOf({
      "a.hasEvidence": "unavailable",
      "b.hasSummary": 0,
      "b.hasRoute": 1,
    });
    expect(
      evaluateWhen(parseWhenExpression("products.a.hasEvidence == 0"), lookup),
    ).toBe("unavailable");
    expect(
      evaluateWhen(parseWhenExpression("!products.a.hasEvidence"), lookup),
    ).toBe("unavailable");
    expect(
      evaluateWhen(
        parseWhenExpression(
          "products.a.hasEvidence == 0 && products.b.hasSummary == 1",
        ),
        lookup,
      ),
    ).toBe(0);
    expect(
      evaluateWhen(
        parseWhenExpression(
          "products.a.hasEvidence == 0 || products.b.hasRoute == 1",
        ),
        lookup,
      ),
    ).toBe(1);
    expect(
      evaluateWhen(
        parseWhenExpression(
          "products.a.hasEvidence == 0 || products.b.hasSummary == 1",
        ),
        lookup,
      ),
    ).toBe("unavailable");
  });

  it("reads no product state for a condition without products", () => {
    let reads = 0;
    const lookup: ProductLookup = () => {
      reads += 1;
      return 1;
    };
    expect(
      evaluateWhen(parseWhenExpression("(1 == 1) && (0 || 1)"), lookup),
    ).toBe(1);
    expect(reads).toBe(0);
  });

  it.each([
    "",
    "products.a.hasEvidence ==",
    "products.a.hasEvidence = 1",
    "products.a.hasNothing == 1",
    "products.a == 1",
    "products.hasEvidence == 1",
    "products.a.hasEvidence == 2",
    "products.a.hasEvidence == 1 1",
    "(products.a.hasEvidence == 1",
    "products.a.hasEvidence == 1)",
    "products.a.hasEvidence == 1 == 1",
  ])("rejects %j as an invalid when condition", (text) => {
    expect(() => parseWhenExpression(text)).toThrow(/invalid when condition/);
  });
});

describe("when conditions in sealed descriptors", () => {
  it("seals a when condition with OMC_GRAPH_WHEN=1", () => {
    setSwitch("1");
    const sealed = sealGraphDescriptor(
      chainWith({ when: "products.a.hasEvidence == 0" }),
    );
    expect(sealed.nodes.find((node) => node.id === "b")).toMatchObject({
      when: "products.a.hasEvidence == 0",
    });
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["0", "0"],
  ])("rejects a when condition with OMC_GRAPH_WHEN %s", (_label, value) => {
    setSwitch(value);
    expect(() =>
      sealGraphDescriptor(chainWith({ when: "products.a.hasEvidence == 0" })),
    ).toThrow(/OMC_GRAPH_WHEN=1/);
  });

  it("reads a sealed descriptor with when conditions with the switch unset", () => {
    setSwitch("1");
    const persisted = JSON.parse(
      JSON.stringify(sealGraphDescriptor(chainWith({ when: "products.a.hasEvidence == 0" }))),
    );
    setSwitch(undefined);
    expect(() => parseSealedGraphDescriptor(persisted)).not.toThrow();
    expect(verifyDescriptorHash(persisted)).toBe(true);
  });

  it("still checks when references structurally with the switch unset", () => {
    setSwitch(undefined);
    expect(
      isGraphDescriptor(chainWith({ when: "products.zzz.hasEvidence == 0" })),
    ).toBe(false);
  });

  it("seals a descriptor without when conditions with the switch unset", () => {
    setSwitch(undefined);
    expect(() => sealGraphDescriptor(chainWith({}))).not.toThrow();
  });

  it("keeps the descriptor hash of a descriptor without when conditions", () => {
    setSwitch(undefined);
    const fixture = JSON.parse(
      readFileSync(
        join(__dirname, "runtime", "fixtures", "back-edge-graph.json"),
        "utf8",
      ),
    ) as GraphDescriptorInput;
    expect(sealGraphDescriptor(fixture).descriptor_hash).toBe(BACK_EDGE_HASH);
  });

  it("rejects a reference to a node that does not exist, naming the node", () => {
    setSwitch("1");
    expect(() =>
      sealGraphDescriptor(chainWith({ when: "products.zzz.hasEvidence == 0" })),
    ).toThrow(/node b when references unknown node zzz/);
  });

  it("rejects a reference to the node itself, naming the node", () => {
    setSwitch("1");
    expect(() =>
      sealGraphDescriptor(chainWith({ when: "products.b.hasEvidence == 0" })),
    ).toThrow(/node b when references node b, which is not a strict ancestor of b/);
  });

  it("rejects a reference to a downstream node, naming the node", () => {
    setSwitch("1");
    expect(() =>
      sealGraphDescriptor(chainWith({ when: "products.term.hasEvidence == 0" })),
    ).toThrow(/node b when references node term, which is not a strict ancestor of b/);
  });

  it("rejects a reference to a parallel sibling, naming the node", () => {
    setSwitch("1");
    const input = chainWith({ when: "products.c.hasEvidence == 0" });
    expect(() =>
      sealGraphDescriptor({
        ...input,
        nodes: [...input.nodes, executableNode("c", "command")],
        edges: [...input.edges, { id: "e-c-term", kind: "fixed", from: "c", to: "term" }],
        entry_node_ids: ["a", "c"],
        concurrency_limit: 2,
      }),
    ).toThrow(/node b when references node c, which is not a strict ancestor of b/);
  });

  it("rejects a reference to a join node, which never has a product, naming the node", () => {
    setSwitch("1");
    const fork = forkJoinDescriptor();
    const input: GraphDescriptorInput = {
      ...fork,
      nodes: [
        ...fork.nodes,
        { ...executableNode("c", "command"), when: "products.join.hasEvidence == 1" },
      ],
      edges: [
        ...fork.edges.filter((edge) => edge.id !== "e-join-term"),
        { id: "e-join-c", kind: "fixed", from: "join", to: "c" },
        { id: "e-c-term", kind: "fixed", from: "c", to: "term" },
      ],
    };
    expect(() => sealGraphDescriptor(input)).toThrow(
      /node c when references join node join, which has no product/,
    );
  });

  it("accepts a reference to a strict ancestor on a path with a parallel branch", () => {
    setSwitch("1");
    const input = chainWith({ when: "products.a.hasEvidence == 0" });
    expect(() =>
      sealGraphDescriptor({
        ...input,
        nodes: [...input.nodes, executableNode("c", "command")],
        edges: [...input.edges, { id: "e-c-term", kind: "fixed", from: "c", to: "term" }],
        entry_node_ids: ["a", "c"],
        concurrency_limit: 2,
      }),
    ).not.toThrow();
  });

  it("rejects a reference that a concurrent entry can bypass", () => {
    setSwitch("1");
    const input = chainWith({ when: "products.a.hasEvidence == 1" });
    expect(() =>
      sealGraphDescriptor({
        ...input,
        nodes: [...input.nodes, executableNode("c", "command")],
        edges: [...input.edges, { id: "e-c-b", kind: "fixed", from: "c", to: "b" }],
        entry_node_ids: ["a", "c"],
        concurrency_limit: 2,
      }),
    ).toThrow(
      /node b when references node a, which is not settled before every activation of b/,
    );
  });

  it("rejects an expression that does not parse, naming the node", () => {
    setSwitch("1");
    expect(() =>
      sealGraphDescriptor(chainWith({ when: "products.a.hasEvidence ==" })),
    ).toThrow(/node b has an invalid when condition/);
  });

  it("rejects a when condition longer than 512 characters", () => {
    setSwitch("1");
    const long = Array.from({ length: 60 }, () => "1 == 1").join(" || ");
    expect(() => sealGraphDescriptor(chainWith({ when: long }))).toThrow(/512/);
  });

  it("rejects a when condition on the terminal verification node", () => {
    setSwitch("1");
    const input = chainWith({});
    const terminal = { ...executableNode("term", "command"), when: "1 == 1" };
    expect(() =>
      sealGraphDescriptor({
        ...input,
        nodes: [input.nodes[0], input.nodes[1], terminal],
      }),
    ).toThrow(/terminal verification node term must not have when/);
  });

  it("rejects a when node with conditional edges and no skip_route", () => {
    setSwitch("1");
    expect(() =>
      sealGraphDescriptor(routedWith({ when: "products.a.hasEvidence == 0" })),
    ).toThrow(/node b has conditional edges and a when condition, so it needs skip_route/);
  });

  it("accepts a skip_route that is a declared route", () => {
    setSwitch("1");
    expect(() =>
      sealGraphDescriptor(
        routedWith({ when: "products.a.hasEvidence == 0", skip_route: "fail" }),
      ),
    ).not.toThrow();
  });

  it("rejects a skip_route that is not a declared route", () => {
    setSwitch("1");
    expect(() =>
      sealGraphDescriptor(
        routedWith({ when: "products.a.hasEvidence == 0", skip_route: "nope" }),
      ),
    ).toThrow(/node b skip_route nope is not a declared route/);
  });

  it("rejects a skip_route on a node without conditional edges", () => {
    setSwitch("1");
    expect(() =>
      sealGraphDescriptor(
        chainWith({ when: "products.a.hasEvidence == 0", skip_route: "fail" }),
      ),
    ).toThrow(/node b sets skip_route but declares no conditional edges/);
  });

  it("rejects on_unavailable or skip_route without a when condition", () => {
    setSwitch("1");
    expect(() =>
      sealGraphDescriptor(chainWith({ on_unavailable: "skip" })),
    ).toThrow(/node b sets on_unavailable or skip_route without when/);
  });

  it("rejects an on_unavailable value other than run or skip", () => {
    setSwitch("1");
    expect(() =>
      sealGraphDescriptor(
        chainWith({
          when: "products.a.hasEvidence == 0",
          on_unavailable: "maybe" as "run",
        }),
      ),
    ).toThrow(/on_unavailable/);
  });
});
