// Copyright (c) 2026 Lauren Tan. MIT; see ../lean/ir.ts.
// Source: pstack c6a1d764ee9eb0308ee099e17c04e566c76128b9, skills/statechart/scripts/test/lean-attribute.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import type { Event, Goal, Script, Step } from "../lean/ir.ts";
import { attribute } from "../lean/passes/attribute.ts";
import { checkTree } from "../lean/passes/check.ts";

const goal = (id: number, overrides: Partial<Goal> = {}): Goal => ({
  id,
  tag: undefined,
  hyps: [],
  target: `G${id}`,
  final: "assigned",
  closedBy: "proof",
  ...overrides,
});

const step = (id: number, text: string, line = id + 1): Step => ({
  id,
  kind: "Lean.Parser.Tactic.tactic",
  text,
  span: { line, column: 2, endLine: line, endColumn: 2 + text.length },
  names: [],
});

const ev = (stepId: number, fields: Partial<Omit<Event, "step">> = {}): Event => ({
  step: stepId,
  before: [],
  after: [],
  assigned: [],
  declared: [],
  reach: [],
  children: [],
  ...fields,
});

test("linear tactic sequence attributes each step to its own goal", () => {
  const script: Script = {
    bodyText: "by intro x; simp; rfl",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0), goal(1), goal(2)],
    hyps: [],
    steps: [step(0, "intro x"), step(1, "simp"), step(2, "rfl")],
    events: [
      ev(0, { before: [0], after: [1], assigned: [0], declared: [1], reach: [[0, [1]]] }),
      ev(1, { before: [1], after: [2], assigned: [1], declared: [2], reach: [[1, [2]]] }),
      ev(2, { before: [2], after: [], assigned: [2], declared: [], reach: [[2, []]] }),
    ],
  };

  const tree = attribute(script);
  checkTree({ script, tree });
  assert.deepEqual(tree.closes.get(0), { step: 0, opens: [1] });
  assert.deepEqual(tree.closes.get(1), { step: 1, opens: [2] });
  assert.deepEqual(tree.closes.get(2), { step: 2, opens: [] });
});

test("cases with inline arms attributes parent split and child closes", () => {
  const script: Script = {
    bodyText: "by cases n with | zero => rfl | succ k => omega",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0), goal(1, { tag: "zero" }), goal(2, { tag: "succ" })],
    hyps: [],
    steps: [step(0, "cases n with"), step(1, "rfl"), step(2, "omega")],
    events: [
      ev(0, {
        before: [0],
        after: [],
        assigned: [0, 1, 2],
        declared: [1, 2],
        reach: [
          [0, [1, 2]],
          [1, []],
          [2, []],
        ],
        children: [
          ev(1, { before: [1], after: [], assigned: [1], reach: [[1, []]] }),
          ev(2, { before: [2], after: [], assigned: [2], reach: [[2, []]] }),
        ],
      }),
    ],
  };

  const tree = attribute(script);
  checkTree({ script, tree });
  assert.deepEqual(tree.closes.get(0), { step: 0, opens: [1, 2] });
  assert.deepEqual(tree.closes.get(1), { step: 1, opens: [] });
  assert.deepEqual(tree.closes.get(2), { step: 2, opens: [] });
});

test("combinator <;> lets children own all closes without container stealing them", () => {
  const script: Script = {
    bodyText: "by constructor <;> rfl",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0), goal(1), goal(2)],
    hyps: [],
    steps: [step(0, "constructor <;> rfl"), step(1, "constructor"), step(2, "rfl"), step(3, "rfl")],
    events: [
      ev(0, {
        before: [0],
        after: [],
        assigned: [0, 1, 2],
        declared: [1, 2],
        reach: [
          [0, [1, 2]],
          [1, []],
          [2, []],
        ],
        children: [
          ev(1, {
            before: [0],
            after: [1, 2],
            assigned: [0],
            declared: [1, 2],
            reach: [[0, [1, 2]]],
          }),
          ev(2, { before: [1], after: [], assigned: [1], reach: [[1, []]] }),
          ev(3, { before: [2], after: [], assigned: [2], reach: [[2, []]] }),
        ],
      }),
    ],
  };

  const tree = attribute(script);
  checkTree({ script, tree });
  assert.deepEqual(tree.closes.get(0), { step: 1, opens: [1, 2] });
  assert.deepEqual(tree.closes.get(1), { step: 2, opens: [] });
  assert.deepEqual(tree.closes.get(2), { step: 3, opens: [] });
});

test("backtracking first and try drop dead branches and gone goals cleanly", () => {
  const script: Script = {
    bodyText: "by first | (constructor; fail) | exact h",
    roots: [{ goal: 0, where: "body" }],
    goals: [
      goal(0),
      goal(1, { final: "gone", closedBy: undefined }),
      goal(2, { final: "gone", closedBy: undefined }),
    ],
    hyps: [],
    steps: [step(0, "first"), step(1, "constructor"), step(2, "exact h")],
    events: [
      ev(0, {
        before: [0],
        after: [],
        assigned: [0],
        declared: [],
        reach: [[0, []]],
        children: [
          ev(1, {
            before: [0],
            after: [1, 2],
            assigned: [0],
            declared: [1, 2],
            reach: [[0, [1, 2]]],
          }),
          ev(2, { before: [0], after: [], assigned: [0], reach: [[0, []]] }),
        ],
      }),
    ],
  };

  const tree = attribute(script);
  checkTree({ script, tree });
  assert.deepEqual(tree.closes.get(0), { step: 2, opens: [] });
});

test("try that rolls back a failing child leaves goal open instead of pointing to gone goals", () => {
  const script: Script = {
    bodyText: "by try (constructor; fail)",
    roots: [{ goal: 0, where: "body" }],
    goals: [
      goal(0, { final: "open", closedBy: undefined }),
      goal(1, { final: "gone", closedBy: undefined }),
      goal(2, { final: "gone", closedBy: undefined }),
    ],
    hyps: [],
    steps: [step(0, "try"), step(1, "constructor")],
    events: [
      ev(0, {
        before: [0],
        after: [0],
        assigned: [],
        declared: [],
        children: [
          ev(1, {
            before: [0],
            after: [1, 2],
            assigned: [0],
            declared: [1, 2],
            reach: [[0, [1, 2]]],
          }),
        ],
      }),
    ],
  };

  const tree = attribute(script);
  checkTree({ script, tree });
  assert.equal(tree.closes.has(0), false);
});

test("spawned sub-proof inside have attaches both sub-proof and continuation goals", () => {
  const script: Script = {
    bodyText: "by have h := by simp; exact h",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0), goal(1), goal(2)],
    hyps: [],
    steps: [step(0, "have h := by simp"), step(1, "simp"), step(2, "exact h")],
    events: [
      ev(0, {
        before: [0],
        after: [2],
        assigned: [0, 1],
        declared: [1, 2],
        reach: [
          [0, [1, 2]],
          [1, []],
        ],
        children: [ev(1, { before: [1], after: [], assigned: [1], reach: [[1, []]] })],
      }),
      ev(2, { before: [2], after: [], assigned: [2], reach: [[2, []]] }),
    ],
  };

  const tree = attribute(script);
  checkTree({ script, tree });
  assert.deepEqual(tree.closes.get(0), { step: 0, opens: [1, 2] });
  assert.deepEqual(tree.closes.get(1), { step: 1, opens: [] });
  assert.deepEqual(tree.closes.get(2), { step: 2, opens: [] });
});

test("multi-goal assignment splits subgoals cleanly by reach without creating multi-parent goals", () => {
  const script: Script = {
    bodyText: "by all_goals constructor",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0), goal(1), goal(2), goal(3), goal(4)],
    hyps: [],
    steps: [step(0, "constructor"), step(1, "all_goals refine"), step(2, "rfl"), step(3, "rfl")],
    events: [
      ev(0, { before: [0], after: [1, 2], assigned: [0], declared: [1, 2], reach: [[0, [1, 2]]] }),
      ev(1, {
        before: [1, 2],
        after: [3, 4],
        assigned: [1, 2],
        declared: [3, 4],
        reach: [
          [1, [3]],
          [2, [4]],
        ],
      }),
      ev(2, { before: [3], after: [], assigned: [3], reach: [[3, []]] }),
      ev(3, { before: [4], after: [], assigned: [4], reach: [[4, []]] }),
    ],
  };

  const tree = attribute(script);
  checkTree({ script, tree });
  assert.deepEqual(tree.closes.get(1), { step: 1, opens: [3] });
  assert.deepEqual(tree.closes.get(2), { step: 1, opens: [4] });
});

test("checkTree rejects gone reachable goals and multi-parent goals", () => {
  const scriptGone: Script = {
    bodyText: "",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0), goal(1, { final: "gone", closedBy: undefined })],
    hyps: [],
    steps: [step(0, "bad")],
    events: [],
  };
  assert.throws(
    () =>
      checkTree({
        script: scriptGone,
        tree: {
          roots: scriptGone.roots,
          closes: new Map([[0, { step: 0, opens: [1] }]]),
          notes: [],
        },
      }),
    /is gone/,
  );

  const scriptMulti: Script = {
    bodyText: "",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0), goal(1), goal(2), goal(3)],
    hyps: [],
    steps: [step(0, "s0"), step(1, "s1"), step(2, "s2"), step(3, "s3")],
    events: [],
  };
  assert.throws(
    () =>
      checkTree({
        script: scriptMulti,
        tree: {
          roots: scriptMulti.roots,
          closes: new Map([
            [0, { step: 0, opens: [1, 2] }],
            [1, { step: 1, opens: [3] }],
            [2, { step: 2, opens: [3] }],
            [3, { step: 3, opens: [] }],
          ]),
          notes: [],
        },
      }),
    /multiple parents/,
  );
});

type GenNode = {
  id: number;
  children: GenNode[];
};

function genTree(branching: number[]): { root: GenNode; allIds: number[] } {
  let nextId = 1;
  const allIds = [0];
  const root: GenNode = { id: 0, children: [] };
  const leaves: GenNode[] = [root];
  for (const arity of branching) {
    if (leaves.length === 0) break;
    const leaf = leaves.shift()!;
    for (let i = 0; i < arity; i++) {
      const ch: GenNode = { id: nextId++, children: [] };
      allIds.push(ch.id);
      leaf.children.push(ch);
      leaves.push(ch);
    }
  }
  return { root, allIds };
}

test("fast-check: random proof trees with injected no-op wrappers and rolled-back dead branches preserve exact attribution", () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 10 }),
      fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }),
      (branching, noiseFlags) => {
        const { root, allIds } = genTree(branching);
        const goals: Goal[] = allIds.map((id) => goal(id));
        const steps: Step[] = [];
        let nextStepId = 0;
        let nextGoneId = allIds.length;
        const expected = new Map<number, { step: number; opens: number[] }>();

        const addStep = (text: string) => {
          const id = nextStepId++;
          steps.push(step(id, text, id + 1));
          return id;
        };

        const emitNode = (
          node: GenNode,
          idx: number,
        ): { event: Event; allAssigned: number[]; allDeclared: number[] } => {
          const sid = addStep(`step_${node.id}`);
          const childIds = node.children.map((c) => c.id);
          expected.set(node.id, { step: sid, opens: childIds });

          const childEvents: Event[] = [];
          const allAssigned: number[] = [node.id];
          const allDeclared: number[] = [...childIds];
          const reachEntries: [number, number[]][] = [[node.id, childIds]];

          const injectDead = noiseFlags[idx % noiseFlags.length] && node.children.length > 0;
          if (injectDead) {
            const deadGoal = nextGoneId++;
            goals.push(goal(deadGoal, { final: "gone", closedBy: undefined }));
            const deadStep = addStep("dead_try");
            childEvents.push(
              ev(deadStep, {
                before: [node.id],
                after: [deadGoal],
                assigned: [node.id],
                declared: [deadGoal],
                reach: [[node.id, [deadGoal]]],
              }),
            );
          }

          for (const [ci, ch] of node.children.entries()) {
            const sub = emitNode(ch, idx + ci + 1);
            childEvents.push(sub.event);
            for (const a of sub.allAssigned) allAssigned.push(a);
            for (const d of sub.allDeclared) allDeclared.push(d);
            reachEntries.push([ch.id, ch.children.map((gc) => gc.id)]);
          }

          const mainEvent = ev(sid, {
            before: [node.id],
            after: [],
            assigned: allAssigned,
            declared: allDeclared,
            reach: reachEntries,
            children: childEvents,
          });

          const wrapNoop = noiseFlags[(idx + 3) % noiseFlags.length];
          if (wrapNoop) {
            const noopStep = addStep("noop_container");
            const noChangeStep = addStep("swap");
            return {
              event: ev(noopStep, {
                before: [node.id],
                after: [],
                assigned: allAssigned,
                declared: allDeclared,
                reach: reachEntries,
                children: [ev(noChangeStep, { before: [node.id], after: [node.id] }), mainEvent],
              }),
              allAssigned,
              allDeclared,
            };
          }

          return { event: mainEvent, allAssigned, allDeclared };
        };

        const built = emitNode(root, 0);
        const script: Script = {
          bodyText: "by ...",
          roots: [{ goal: 0, where: "body" }],
          goals,
          hyps: [],
          steps,
          events: [built.event],
        };

        const tree = attribute(script);
        checkTree({ script, tree });
        for (const [gid, exp] of expected) {
          assert.deepEqual(tree.closes.get(gid), exp);
        }
      },
    ),
    { numRuns: 100, seed: 372 },
  );
});
