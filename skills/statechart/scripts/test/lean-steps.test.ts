// Copyright (c) 2026 Lauren Tan. MIT; see ../lean/ir.ts.
// Source: pstack c6a1d764ee9eb0308ee099e17c04e566c76128b9, skills/statechart/scripts/test/lean-steps.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProofChart } from "../lean/backends/proof-chart.ts";
import { renderFlow } from "../lean/backends/mermaid.ts";
import { parseFacts } from "../lean/frontends/facts.ts";
import {
  type Decl,
  type Event,
  type Facts,
  FORMAT_VERSION,
  type Goal,
  type Script,
  type Step,
  SUPPORTED_LEAN,
} from "../lean/ir.ts";
import { attribute } from "../lean/passes/attribute.ts";
import { buildBlocks } from "../lean/passes/blocks.ts";
import { budgetBlocks } from "../lean/passes/budget.ts";
import { checkTree } from "../lean/passes/check.ts";
import { contract } from "../lean/passes/contract.ts";
import { foldSiblings } from "../lean/passes/fold.ts";
import { inlineBlocks } from "../lean/passes/inline.ts";
import { markBlocks } from "../lean/passes/mark.ts";
import { analyzeTrust } from "../lean/passes/trust.ts";
import { compileLean } from "../lean/pipeline.ts";

const goal = (id: number, overrides: Partial<Goal> = {}): Goal => ({
  id,
  tag: undefined,
  hyps: [],
  target: `P ${id}`,
  final: "assigned",
  closedBy: "proof",
  ...overrides,
});

const step = (id: number, text: string, overrides: Partial<Step> = {}): Step => ({
  id,
  kind: "Lean.Parser.Tactic.tactic",
  text,
  span: { line: id + 1, column: 2, endLine: id + 1, endColumn: 2 + text.length },
  names: [],
  ...overrides,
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

const baseFacts = (script: Script, overrides: Partial<Facts> = {}): Facts => ({
  format: FORMAT_VERSION,
  lean: SUPPORTED_LEAN,
  file: "T.lean",
  module: "T",
  package: "pkg",
  target: "T.thm",
  targetSpan: { line: 1, column: 0, endLine: 20, endColumn: 1 },
  axioms: [],
  decls: [
    {
      name: "T.thm",
      userName: "T.thm",
      kind: "theorem",
      visible: true,
      isUserDef: false,
      module: "T",
      line: 1,
      doc: undefined,
      statement: "True",
      group: ["T.thm"],
      uses: [],
      sorries: [],
    },
  ],
  outside: [],
  script,
  messages: [],
  ...overrides,
});

test("blocks collapses linear chains and splits on branches", () => {
  const script: Script = {
    bodyText: "by intro a; intro b; constructor; exact h1; exact h2",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0), goal(1), goal(2), goal(3, { tag: "left" }), goal(4, { tag: "right" })],
    hyps: [],
    steps: [
      step(0, "intro a"),
      step(1, "intro b"),
      step(2, "constructor"),
      step(3, "exact h1"),
      step(4, "exact h2"),
    ],
    events: [
      ev(0, { before: [0], after: [1], assigned: [0], declared: [1], reach: [[0, [1]]] }),
      ev(1, { before: [1], after: [2], assigned: [1], declared: [2], reach: [[1, [2]]] }),
      ev(2, { before: [2], after: [3, 4], assigned: [2], declared: [3, 4], reach: [[2, [3, 4]]] }),
      ev(3, { before: [3], after: [], assigned: [3], reach: [[3, []]] }),
      ev(4, { before: [4], after: [], assigned: [4], reach: [[4, []]] }),
    ],
  };

  const tree = attribute(script);
  checkTree({ script, tree });
  const roots = buildBlocks(tree);
  assert.equal(roots.length, 1);
  assert.deepEqual(roots[0].block.steps, [0, 1, 2]);
  assert.equal(roots[0].block.into.length, 2);
  assert.deepEqual(roots[0].block.into[0].steps, [3]);
  assert.deepEqual(roots[0].block.into[1].steps, [4]);
});

for (const shape of ["linear", "branch", "leaf"] as const) {
  for (const closedBy of ["sorry", "error", "proof"] as const) {
    test(`compileLean preserves ${closedBy} goal classification through ${shape} proof blocks`, () => {
      const children = shape === "linear" ? [1] : shape === "branch" ? [1, 2, 3] : [];
      const script: Script = {
        bodyText: "by first; finish",
        roots: [{ goal: 0, where: "body" }],
        goals: [goal(0, { closedBy }), ...children.map((id) => goal(id))],
        hyps: [],
        steps: [step(0, "first"), ...children.map((id) => step(id, "finish"))],
        events: [
          ev(0, { before: [0], after: children, assigned: [0], declared: children, reach: [[0, children]] }),
          ...children.map((id) => ev(id, { before: [id], assigned: [id], reach: [[id, []]] })),
        ],
      };
      const facts = parseFacts(JSON.stringify(baseFacts(script)));
      for (const tactics of [false, true]) {
        const output = compileLean(facts, { tactics });
        const proof = output.files.get("proof.mmd");
        assert.ok(proof);
        assert.equal(output.files.get("report.md"), output.report);
        assert.deepEqual(JSON.parse(output.files.get("facts.json")!).script.goals, JSON.parse(JSON.stringify(script.goals)));
        if (closedBy === "proof") {
          assert.equal(output.exit, 0);
          assert.match(output.report, /^Clean\. Closed proof/m);
          assert.match(output.report, /\(clean, assigned, proof\)/);
          assert.doesNotMatch(proof, /class b\d+ (?:sorry|error)\b/);
        } else {
          assert.equal(output.exit, 1, `${shape} ${closedBy}: ${output.report}`);
          assert.match(output.report, /^Audit findings:/m);
          assert.doesNotMatch(output.report, /^Clean\./m);
          assert.match(output.report, new RegExp(`\\(${closedBy}, assigned, ${closedBy}\\)`));
          assert.match(proof, new RegExp(`class b\\d+ ${closedBy}\\b`));
          assert.match(proof, closedBy === "sorry" ? /Unproven gap \(sorry\)/ : /Failing step/);
        }
      }
    });
  }
}

for (const closedBy of ["sorry", "error"] as const) {
  test(`compileLean keeps an interior ${closedBy} goal visible in a spawned sub-proof`, () => {
    const script: Script = {
      bodyText: "by have h := by first; finish; exact h",
      roots: [{ goal: 0, where: "body" }],
      goals: [goal(0), goal(1), goal(2, { closedBy }), goal(3), goal(4)],
      hyps: [],
      steps: [
        step(0, "have h := by first; finish", { span: { line: 2, column: 2, endLine: 4, endColumn: 20 } }),
        step(1, "first", { span: { line: 2, column: 15, endLine: 2, endColumn: 20 } }),
        step(2, "middle", { span: { line: 3, column: 4, endLine: 3, endColumn: 10 } }),
        step(3, "finish", { span: { line: 4, column: 4, endLine: 4, endColumn: 10 } }),
        step(4, "exact h", { span: { line: 5, column: 2, endLine: 5, endColumn: 9 } }),
      ],
      events: [
        ev(0, {
          before: [0], after: [4], assigned: [0, 1, 2, 3], declared: [1, 2, 3, 4],
          reach: [[0, [1, 4]], [1, [2]], [2, [3]], [3, []]],
          children: [
            ev(1, { before: [1], after: [2], assigned: [1], declared: [2], reach: [[1, [2]]] }),
            ev(2, { before: [2], after: [3], assigned: [2], declared: [3], reach: [[2, [3]]] }),
            ev(3, { before: [3], assigned: [3], reach: [[3, []]] }),
          ],
        }),
        ev(4, { before: [4], assigned: [4], reach: [[4, []]] }),
      ],
    };
    const output = compileLean(parseFacts(JSON.stringify(baseFacts(script))));
    assert.equal(output.exit, 1, output.report);
    assert.match(output.report, /^Audit findings:/m);
    assert.doesNotMatch(output.report, /^Clean\./m);
    assert.match(output.report, new RegExp(`\\(${closedBy}, assigned, proof\\)`));
    assert.match(output.files.get("proof.mmd")!, new RegExp(`class b\\d+ ${closedBy}\\b`));
  });
}

test("inline folds clean 1-step spawned sub-proofs and refuses marked sub-proofs", () => {
  const cleanScript: Script = {
    bodyText: "by have h := by decide; exact h",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0), goal(1), goal(2)],
    hyps: [],
    steps: [
      step(0, "have h := by decide", { span: { line: 2, column: 2, endLine: 2, endColumn: 21 } }),
      step(1, "decide", { span: { line: 2, column: 15, endLine: 2, endColumn: 21 } }),
      step(2, "exact h", { span: { line: 3, column: 2, endLine: 3, endColumn: 9 } }),
    ],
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

  const factsClean = baseFacts(cleanScript);
  const graph = contract(factsClean);
  const trust = analyzeTrust(graph);
  const tree = attribute(cleanScript);
  const marked = markBlocks({
    roots: buildBlocks(tree),
    script: cleanScript,
    tree,
    facts: factsClean,
    trust,
  });
  const inlined = inlineBlocks({ roots: marked, script: cleanScript });

  assert.equal(inlined[0].block.into.length, 0);
  assert.deepEqual(inlined[0].block.steps, [0, 2]);
  assert.deepEqual(inlined[0].block.inlined.get(0), ["decide"]);

  const sorryScript: Script = {
    ...cleanScript,
    goals: [goal(0), goal(1, { closedBy: "sorry" }), goal(2)],
    steps: [
      step(0, "have h := by sorry", { span: { line: 2, column: 2, endLine: 2, endColumn: 20 } }),
      step(1, "sorry", { span: { line: 2, column: 15, endLine: 2, endColumn: 20 } }),
      step(2, "exact h", { span: { line: 3, column: 2, endLine: 3, endColumn: 9 } }),
    ],
  };
  const factsSorry = baseFacts(sorryScript, {
    axioms: ["sorryAx"],
    decls: [
      {
        ...factsClean.decls[0],
        uses: ["sorryAx"],
        sorries: [{ synthetic: false, at: { line: 2, column: 15 } }],
      },
    ],
    outside: [{ name: "sorryAx", kind: "axiom", home: "Init.Prelude", axioms: ["sorryAx"] }],
  });
  const treeS = attribute(sorryScript);
  const markedS = markBlocks({
    roots: buildBlocks(treeS),
    script: sorryScript,
    tree: treeS,
    facts: factsSorry,
    trust: analyzeTrust(contract(factsSorry)),
  });
  const inlinedS = inlineBlocks({ roots: markedS, script: sorryScript });
  assert.equal(inlinedS[0].block.into.length, 2);
  assert.ok(inlinedS[0].block.into[0].marks.has("sorry"));
});

test("mark recovers dropped failing no-change step as errorLabel and marks restsOn from trust", () => {
  const script: Script = {
    bodyText: "by apply helper; omega",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0), goal(1, { final: "assigned", closedBy: "error" })],
    hyps: [],
    steps: [
      step(0, "apply helper", {
        span: { line: 2, column: 2, endLine: 2, endColumn: 14 },
        names: ["T.helper"],
      }),
      step(1, "omega", {
        span: { line: 3, column: 2, endLine: 3, endColumn: 7 },
      }),
    ],
    events: [
      ev(0, { before: [0], after: [1], assigned: [0], declared: [1], reach: [[0, [1]]] }),
      ev(1, { before: [1], after: [1], assigned: [] }),
    ],
  };
  const facts = baseFacts(script, {
    axioms: ["sorryAx"],
    decls: [
      {
        name: "T.thm",
        userName: "T.thm",
        kind: "theorem",
        visible: true,
        isUserDef: false,
        module: "T",
        line: 1,
        doc: undefined,
        statement: "False",
        group: ["T.thm"],
        uses: ["T.helper", "sorryAx"],
        sorries: [{ synthetic: true, at: { line: 3, column: 2 } }],
      },
      {
        name: "T.helper",
        userName: "T.helper",
        kind: "theorem",
        visible: true,
        isUserDef: false,
        module: "T",
        line: 10,
        doc: undefined,
        statement: "False",
        group: ["T.helper"],
        uses: ["sorryAx"],
        sorries: [{ synthetic: false, at: { line: 11, column: 2 } }],
      },
    ],
    outside: [{ name: "sorryAx", kind: "axiom", home: "Init.Prelude", axioms: ["sorryAx"] }],
    messages: [
      { severity: "error", at: { line: 3, column: 2 }, text: "omega could not prove the goal" },
    ],
  });

  const out = compileLean(facts);
  assert.equal(out.exit, 1);
  const mmd = out.files.get("proof.mmd") ?? "";
  assert.match(mmd, /Failing step: omega/);
  assert.match(mmd, /class b0 error/);

  const outTactics = compileLean(facts, { tactics: true });
  assert.match(outTactics.files.get("proof.mmd") ?? "", /error: omega/);
});

test("fold keeps 2 distinct-goal branches separate, folds 3+ distinct-goal branches without false claims, and folds 2 identical-goal branches", () => {
  const twoDistinct: Script = {
    bodyText: "by cases x <;> simp",
    roots: [{ goal: 0, where: "body" }],
    goals: [
      goal(0),
      goal(1, { tag: "a", target: "P 1" }),
      goal(2, { tag: "b", target: "P 2" }),
      goal(3, { tag: "c", target: "P 3", closedBy: "sorry" }),
    ],
    hyps: [],
    steps: [
      step(0, "cases x"),
      step(1, "simp", { span: { line: 3, column: 2, endLine: 3, endColumn: 6 } }),
      step(2, "simp", { span: { line: 4, column: 2, endLine: 4, endColumn: 6 } }),
      step(3, "sorry", { span: { line: 5, column: 2, endLine: 5, endColumn: 7 } }),
    ],
    events: [
      ev(0, {
        before: [0],
        after: [1, 2, 3],
        assigned: [0],
        declared: [1, 2, 3],
        reach: [[0, [1, 2, 3]]],
      }),
      ev(1, { before: [1], after: [], assigned: [1], reach: [[1, []]] }),
      ev(2, { before: [2], after: [], assigned: [2], reach: [[2, []]] }),
      ev(3, { before: [3], after: [], assigned: [3], reach: [[3, []]] }),
    ],
  };

  const facts2 = baseFacts(twoDistinct, {
    axioms: ["sorryAx"],
    decls: [
      {
        ...baseFacts(twoDistinct).decls[0],
        uses: ["sorryAx"],
        sorries: [{ synthetic: false, at: { line: 5, column: 2 } }],
      },
    ],
    outside: [{ name: "sorryAx", kind: "axiom", home: "Init.Prelude", axioms: ["sorryAx"] }],
  });
  const tree2 = attribute(twoDistinct);
  const folded2 = foldSiblings({
    roots: markBlocks({
      roots: buildBlocks(tree2),
      script: twoDistinct,
      tree: tree2,
      facts: facts2,
      trust: analyzeTrust(contract(facts2)),
    }),
    script: twoDistinct,
  });
  assert.equal(folded2[0].block.into.length, 3);
  assert.equal(folded2[0].block.into[0].times, 1);
  assert.equal(folded2[0].block.into[1].times, 1);
  assert.ok(folded2[0].block.into[2].marks.has("sorry"));

  const threeDistinct: Script = {
    bodyText: "by cases c <;> simp",
    roots: [{ goal: 0, where: "body" }],
    goals: [
      goal(0, { target: "score c = 1" }),
      goal(1, { tag: "red", target: "score red = 1" }),
      goal(2, { tag: "green", target: "score green = 1" }),
      goal(3, { tag: "blue", target: "score blue = 1" }),
    ],
    hyps: [],
    steps: [step(0, "cases c"), step(1, "simp"), step(2, "simp"), step(3, "simp")],
    events: [
      ev(0, {
        before: [0],
        after: [1, 2, 3],
        assigned: [0],
        declared: [1, 2, 3],
        reach: [[0, [1, 2, 3]]],
      }),
      ev(1, { before: [1], after: [], assigned: [1], reach: [[1, []]] }),
      ev(2, { before: [2], after: [], assigned: [2], reach: [[2, []]] }),
      ev(3, { before: [3], after: [], assigned: [3], reach: [[3, []]] }),
    ],
  };
  const out3 = compileLean(baseFacts(threeDistinct));
  const mmd3 = out3.files.get("proof.mmd") ?? "";
  assert.match(mmd3, /×3 \(red, green, blue\)/);
  assert.doesNotMatch(mmd3, /score red = 1/);
  assert.match(out3.report, /score red = 1/);
  assert.match(out3.report, /score green = 1/);
  assert.match(out3.report, /score blue = 1/);

  const twoIdentical: Script = {
    bodyText: "by constructor <;> rfl",
    roots: [{ goal: 0, where: "body" }],
    goals: [
      goal(0, { target: "True ∧ True" }),
      goal(1, { tag: "left", target: "True" }),
      goal(2, { tag: "right", target: "True" }),
    ],
    hyps: [],
    steps: [step(0, "constructor"), step(1, "rfl"), step(2, "rfl")],
    events: [
      ev(0, {
        before: [0],
        after: [1, 2],
        assigned: [0],
        declared: [1, 2],
        reach: [[0, [1, 2]]],
      }),
      ev(1, { before: [1], after: [], assigned: [1], reach: [[1, []]] }),
      ev(2, { before: [2], after: [], assigned: [2], reach: [[2, []]] }),
    ],
  };
  const outSame = compileLean(baseFacts(twoIdentical));
  const mmdSame = outSame.files.get("proof.mmd") ?? "";
  assert.match(mmdSame, /×2 \(left, right\)/);
  assert.match(mmdSame, /True/);
  assert.match(outSame.report, /root\.0\[1\]/);
  assert.match(outSame.report, /root\.0\[2\]/);
});

test("budgetBlocks summarizes largest clean subtrees and preserves all marked blocks", () => {
  const goals: Goal[] = [goal(0)];
  const steps: Step[] = [step(0, "split_root")];
  const rootChildren: number[] = [];
  const events: Event[] = [];
  let gid = 1;
  let sid = 1;

  for (let b = 0; b < 3; b++) {
    const branchId = gid++;
    goals.push(goal(branchId, { tag: `branch_${b}` }));
    rootChildren.push(branchId);
    const bStep = sid++;
    steps.push(step(bStep, `split_${b}`));
    const leaf1 = gid++;
    const leaf2 = gid++;
    goals.push(goal(leaf1, { closedBy: b === 2 ? "sorry" : "proof" }));
    goals.push(goal(leaf2));
    const l1Step = sid++;
    const l2Step = sid++;
    steps.push(step(l1Step, b === 2 ? "sorry" : `leaf_${b}_1`));
    steps.push(step(l2Step, `leaf_${b}_2`));
    events.push(
      ev(bStep, {
        before: [branchId],
        after: [leaf1, leaf2],
        assigned: [branchId],
        declared: [leaf1, leaf2],
        reach: [[branchId, [leaf1, leaf2]]],
      }),
    );
    events.push(
      ev(l1Step, { before: [leaf1], after: [], assigned: [leaf1], reach: [[leaf1, []]] }),
    );
    events.push(
      ev(l2Step, { before: [leaf2], after: [], assigned: [leaf2], reach: [[leaf2, []]] }),
    );
  }
  events.unshift(
    ev(0, {
      before: [0],
      after: rootChildren,
      assigned: [0],
      declared: rootChildren,
      reach: [[0, rootChildren]],
    }),
  );

  const script: Script = {
    bodyText: "by ...",
    roots: [{ goal: 0, where: "body" }],
    goals,
    hyps: [],
    steps,
    events,
  };
  const facts = baseFacts(script, {
    axioms: ["sorryAx"],
    decls: [
      {
        ...baseFacts(script).decls[0],
        uses: ["sorryAx"],
        sorries: [{ synthetic: false, at: undefined }],
      },
    ],
    outside: [{ name: "sorryAx", kind: "axiom", home: "Init.Prelude", axioms: ["sorryAx"] }],
  });

  const graph = contract(facts);
  const tree = attribute(script);
  const marked = markBlocks({
    roots: buildBlocks(tree),
    script,
    tree,
    facts,
    trust: analyzeTrust(graph),
  });
  const folded = foldSiblings({ roots: marked, script });
  const budgeted = budgetBlocks({ roots: folded, limit: 6 });

  assert.equal(budgeted.totalBlocks, 10);
  assert.ok(budgeted.shownBlocks <= 6);
  assert.ok(budgeted.hiddenBlocks > 0);
  const mmd = renderFlow(buildProofChart({ budgeted, script, facts, graph }));
  assert.match(mmd, /all proven/);
  assert.match(mmd, /sorry/);
});

test("errors outside targetSpan do not fail a clean theorem", () => {
  const script: Script = {
    bodyText: "by rfl",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0)],
    hyps: [],
    steps: [step(0, "rfl", { span: { line: 2, column: 2, endLine: 2, endColumn: 5 } })],
    events: [ev(0, { before: [0], after: [], assigned: [0], reach: [[0, []]] })],
  };
  const facts = baseFacts(script, {
    targetSpan: { line: 1, column: 0, endLine: 3, endColumn: 0 },
    messages: [
      { severity: "error", at: { line: 50, column: 2 }, text: "unrelated theorem failed" },
    ],
  });
  const out = compileLean(facts);
  assert.equal(out.exit, 0);
  assert.match(out.report, /Clean\. Closed proof/);
  assert.doesNotMatch(out.report, /unrelated theorem failed/);
});

test("tactics mode preserves unproven badges and lemma chart styles all trust.below lemmas", () => {
  const script: Script = {
    bodyText: "by exact midB",
    roots: [{ goal: 0, where: "body" }],
    goals: [goal(0)],
    hyps: [],
    steps: [step(0, "exact midB", { names: ["T.midB"] })],
    events: [ev(0, { before: [0], after: [], assigned: [0], reach: [[0, []]] })],
  };
  const facts = baseFacts(script, {
    axioms: ["sorryAx"],
    decls: [
      {
        name: "T.thm",
        userName: "T.thm",
        kind: "theorem",
        visible: true,
        isUserDef: false,
        module: "T",
        line: 1,
        doc: undefined,
        statement: "True",
        group: ["T.thm"],
        uses: ["T.midA", "T.midB"],
        sorries: [],
      },
      {
        name: "T.midA",
        userName: "T.midA",
        kind: "theorem",
        visible: true,
        isUserDef: false,
        module: "T",
        line: 2,
        doc: undefined,
        statement: "True",
        group: ["T.midA"],
        uses: ["T.gap"],
        sorries: [],
      },
      {
        name: "T.midB",
        userName: "T.midB",
        kind: "theorem",
        visible: true,
        isUserDef: false,
        module: "T",
        line: 3,
        doc: undefined,
        statement: "True",
        group: ["T.midB"],
        uses: ["T.gap"],
        sorries: [],
      },
      {
        name: "T.gap",
        userName: "T.gap",
        kind: "theorem",
        visible: true,
        isUserDef: false,
        module: "T",
        line: 4,
        doc: undefined,
        statement: "True",
        group: ["T.gap"],
        uses: ["sorryAx"],
        sorries: [{ synthetic: false, at: { line: 4, column: 2 } }],
      },
    ],
    outside: [{ name: "sorryAx", kind: "axiom", home: "Init.Prelude", axioms: ["sorryAx"] }],
  });

  const outTactics = compileLean(facts, { tactics: true });
  assert.equal(outTactics.exit, 1);
  assert.match(outTactics.files.get("proof.mmd") ?? "", /exact midB/);
  assert.match(outTactics.files.get("proof.mmd") ?? "", /Depends on unproven gap/);

  const lemmasMmd = outTactics.files.get("lemmas.mmd") ?? "";
  const doubtClasses = [...lemmasMmd.matchAll(/^ {2}class n\d+ doubtPath$/gm)];
  assert.equal(doubtClasses.length, 2, lemmasMmd);
});

test("fold preserves nested child goals in report.md and intersects lemmas on different-goal folds", () => {
  const script: Script = {
    bodyText: "by split3",
    roots: [{ goal: 0, where: "body" }],
    hyps: [],
    goals: [
      goal(0, { target: "TopGoal" }),
      goal(1, { tag: "c1", target: "Mid1" }),
      goal(2, { tag: "c2", target: "Mid2" }),
      goal(3, { tag: "c3", target: "Mid3" }),
      goal(4, { tag: "l1", target: "Leaf1" }),
      goal(5, { tag: "r1", target: "Right1" }),
      goal(6, { tag: "l2", target: "Leaf2" }),
      goal(7, { tag: "r2", target: "Right2" }),
      goal(8, { tag: "l3", target: "Leaf3" }),
      goal(9, { tag: "r3", target: "Right3" }),
    ],
    steps: [
      step(0, "split3"),
      step(1, "split2", { names: ["T.common", "T.onlyA"] }),
      step(2, "split2", { names: ["T.common", "T.onlyB"] }),
      step(3, "split2", { names: ["T.common", "T.onlyC"] }),
      step(4, "rfl"),
      step(5, "trivial"),
      step(6, "rfl"),
      step(7, "trivial"),
      step(8, "rfl"),
      step(9, "trivial"),
    ],
    events: [
      ev(0, {
        before: [0],
        after: [1, 2, 3],
        assigned: [0],
        declared: [1, 2, 3],
        reach: [[0, [1, 2, 3]]],
      }),
      ev(1, {
        before: [1, 2, 3],
        after: [4, 5, 2, 3],
        assigned: [1],
        declared: [4, 5],
        reach: [[1, [4, 5]]],
      }),
      ev(4, { before: [4, 5, 2, 3], after: [5, 2, 3], assigned: [4], reach: [[4, []]] }),
      ev(5, { before: [5, 2, 3], after: [2, 3], assigned: [5], reach: [[5, []]] }),
      ev(2, {
        before: [2, 3],
        after: [6, 7, 3],
        assigned: [2],
        declared: [6, 7],
        reach: [[2, [6, 7]]],
      }),
      ev(6, { before: [6, 7, 3], after: [7, 3], assigned: [6], reach: [[6, []]] }),
      ev(7, { before: [7, 3], after: [3], assigned: [7], reach: [[7, []]] }),
      ev(3, {
        before: [3],
        after: [8, 9],
        assigned: [3],
        declared: [8, 9],
        reach: [[3, [8, 9]]],
      }),
      ev(8, { before: [8, 9], after: [9], assigned: [8], reach: [[8, []]] }),
      ev(9, { before: [9], after: [], assigned: [9], reach: [[9, []]] }),
    ],
  };
  const facts = baseFacts(script, {
    target: "T.nested",
    decls: [
      {
        name: "T.nested",
        userName: "T.nested",
        kind: "theorem",
        visible: true,
        isUserDef: false,
        module: "T",
        line: 1,
        doc: undefined,
        statement: "True",
        group: ["T.nested"],
        uses: ["T.common", "T.onlyA", "T.onlyB", "T.onlyC"],
        sorries: [],
      },
      ...["T.common", "T.onlyA", "T.onlyB", "T.onlyC"].map((name, i): Decl => ({
        name,
        userName: name,
        kind: "theorem",
        visible: true,
        isUserDef: false,
        module: "T",
        line: i + 2,
        doc: undefined,
        statement: "True",
        group: [name],
        uses: [],
        sorries: [],
      })),
    ],
  });

  const out = compileLean(facts);
  assert.equal(out.exit, 0);
  const proofMmd = out.files.get("proof.mmd") ?? "";
  assert.match(proofMmd, /×3 \(c1, c2, c3\)/);
  assert.match(proofMmd, /uses common/);
  assert.doesNotMatch(proofMmd, /onlyA|onlyB|onlyC/);
  assert.doesNotMatch(proofMmd, /Mid1|Leaf1|Right1/);
  for (const target of [
    "TopGoal",
    "Mid1",
    "Mid2",
    "Mid3",
    "Leaf1",
    "Right1",
    "Leaf2",
    "Right2",
    "Leaf3",
    "Right3",
  ]) {
    assert.match(out.report, new RegExp(`⊢ ${target}`), `report.md missing ${target}`);
  }
});
