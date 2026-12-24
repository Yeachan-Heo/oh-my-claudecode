// Copyright (c) 2026 Lauren Tan. MIT; see ../lean/ir.ts.
// Source: pstack c6a1d764ee9eb0308ee099e17c04e566c76128b9, skills/statechart/scripts/test/lean-view.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { checkLeanView } from "../lean/frontends/view.ts";
import {
  clipLine,
  type Decl,
  type Facts,
  FORMAT_VERSION,
  humanCaseTag,
  stripCasePrefix,
  summarizeDoc,
  SUPPORTED_LEAN,
} from "../lean/ir.ts";
import { compileLean } from "../lean/pipeline.ts";

const makeDecl = (name: string, overrides: Partial<Decl> = {}): Decl => ({
  name,
  userName: name,
  kind: "theorem",
  visible: true,
  isUserDef: false,
  module: "Pkg.Mod",
  line: 1,
  doc: undefined,
  statement: "True",
  group: [name],
  uses: [],
  sorries: [],
  ...overrides,
});

const richFacts = (): Facts => ({
  format: FORMAT_VERSION,
  lean: SUPPORTED_LEAN,
  file: "Pkg/Mod.lean",
  module: "Pkg.Mod",
  package: "pkg",
  target: "Pkg.main",
  targetSpan: { line: 1, column: 0, endLine: 20, endColumn: 1 },
  axioms: ["propext"],
  decls: [
    makeDecl("Pkg.main", {
      doc: "Reuse stays sound after a base advance. Extra detail omitted.",
      uses: ["Pkg.plumbing", "Pkg.leaf"],
    }),
    makeDecl("Pkg.plumbing", {
      doc: "Low-level plumbing helper.",
      uses: ["Pkg.leaf", "propext"],
    }),
    makeDecl("Pkg.leaf", {
      doc: "Ancestry is antisymmetric: two commits that reach each other are one.",
      module: "Pkg.Ancestry",
    }),
  ],
  outside: [{ name: "propext", kind: "axiom", home: "Init.Core", axioms: ["propext"] }],
  script: {
    bodyText: "by intro a; constructor ...",
    roots: [{ goal: 0, where: "body" }],
    goals: [
      {
        id: 0,
        tag: undefined,
        hyps: [0, 1, 2],
        target: "∀ a, Common a ↔ Anc a",
        final: "assigned",
        closedBy: "proof",
      },
      {
        id: 1,
        tag: "mp",
        hyps: [0, 1, 2],
        target: "Common a → Anc a",
        final: "assigned",
        closedBy: "proof",
      },
      {
        id: 2,
        tag: "mp.inl",
        hyps: [0, 1, 2, 3],
        target: "Anc a",
        final: "assigned",
        closedBy: "proof",
      },
      {
        id: 3,
        tag: "mp.inr",
        hyps: [0, 1, 2, 4],
        target: "Anc a",
        final: "assigned",
        closedBy: "proof",
      },
      {
        id: 4,
        tag: "mpr",
        hyps: [0, 1, 2],
        target: "Anc a → Common a",
        final: "assigned",
        closedBy: "proof",
      },
    ],
    hyps: [
      { name: "C", type: "Type", value: undefined },
      { name: "par", type: "C → C → Prop", value: undefined },
      { name: "wf", type: "Acyclic par", value: undefined },
      { name: "aListed", type: "listed a", value: undefined },
      { name: "onT0", type: "Anc par t0 a", value: undefined },
    ],
    steps: [
      {
        id: 0,
        kind: "Lean.Parser.Tactic.constructor",
        text: "constructor",
        span: { line: 2, column: 2, endLine: 2, endColumn: 13 },
        names: [],
      },
      {
        id: 1,
        kind: "Lean.Parser.Tactic.cases",
        text: "cases h",
        span: { line: 3, column: 2, endLine: 3, endColumn: 9 },
        names: [],
      },
      {
        id: 2,
        kind: "Lean.Parser.Tactic.exact",
        text: "exact leaf_left",
        span: { line: 4, column: 4, endLine: 4, endColumn: 19 },
        names: ["Pkg.leaf"],
      },
      {
        id: 3,
        kind: "Lean.Parser.Tactic.exact",
        text: "exact leaf_right",
        span: { line: 5, column: 4, endLine: 5, endColumn: 20 },
        names: [],
      },
      {
        id: 4,
        kind: "Lean.Parser.Tactic.exact",
        text: "exact reverse_ok",
        span: { line: 6, column: 2, endLine: 6, endColumn: 18 },
        names: ["Pkg.plumbing"],
      },
    ],
    events: [
      {
        step: 0,
        before: [0],
        after: [1, 4],
        assigned: [0],
        declared: [1, 4],
        reach: [[0, [1, 4]]],
        children: [],
      },
      {
        step: 1,
        before: [1],
        after: [2, 3],
        assigned: [1],
        declared: [2, 3],
        reach: [[1, [2, 3]]],
        children: [],
      },
      {
        step: 2,
        before: [2],
        after: [],
        assigned: [2],
        declared: [],
        reach: [[2, []]],
        children: [],
      },
      {
        step: 3,
        before: [3],
        after: [],
        assigned: [3],
        declared: [],
        reach: [[3, []]],
        children: [],
      },
      {
        step: 4,
        before: [4],
        after: [],
        assigned: [4],
        declared: [],
        reach: [[4, []]],
        children: [],
      },
    ],
  },
  messages: [],
});

test("clipLine and summarizeDoc truncate on word or clause boundaries without mid-word cuts", () => {
  const longDoc = "Ancestry is antisymmetric: two commits that reach each other are one.";
  assert.equal(summarizeDoc(longDoc, 64), "Ancestry is antisymmetric");

  const longSentence = "Every listed commit descends from the old tip by walking parent links.";
  const clipped = clipLine(longSentence, 40);
  assert.equal(clipped, "Every listed commit descends from the…");
  assert.equal(clipped.includes("old…"), false);
  assert.ok(clipped.length <= 40);

  const astral = "𝕏".repeat(20);
  const clippedAstral = clipLine(astral, 10);
  assert.equal(Array.from(clippedAstral).length, 10);
  assert.equal(clippedAstral.includes("\ufffd"), false);
});

test("standard case tags translate to plain English and strip repeated parent prefixes", () => {
  assert.equal(humanCaseTag("mp"), "Forward");
  assert.equal(humanCaseTag("mpr"), "Reverse");
  assert.equal(humanCaseTag("inl"), "Left case");
  assert.equal(humanCaseTag("inr"), "Right case");
  assert.equal(humanCaseTag("zero"), "Base case");
  assert.equal(humanCaseTag("succ"), "Inductive step");
  assert.equal(humanCaseTag("nil"), "Empty list");
  assert.equal(humanCaseTag("cons"), "Non-empty list");
  assert.equal(humanCaseTag("true"), "When true");
  assert.equal(humanCaseTag("false"), "When false");

  assert.equal(stripCasePrefix({ rawTag: "mp.inl", ancestorTags: ["mp"] }), "inl");
  assert.equal(
    humanCaseTag(stripCasePrefix({ rawTag: "mp.inl", ancestorTags: ["mp"] })),
    "Left case",
  );
  assert.equal(
    humanCaseTag(stripCasePrefix({ rawTag: "mp.inr", ancestorTags: ["mp"] })),
    "Right case",
  );
});

test("cleaner defaults omit root binder preamble and raw tactics, lead lemmas with docstrings, and keep full details in report.md", () => {
  const out = compileLean(richFacts());
  assert.equal(out.exit, 0);

  const lemmasMmd = out.files.get("lemmas.mmd") ?? "";
  assert.match(lemmasMmd, /Reuse stays sound after a base advance\.<br\/>main/);
  assert.match(lemmasMmd, /Ancestry is antisymmetric<br\/>leaf/);
  assert.match(lemmasMmd, /Arrows mean uses/);
  assert.match(lemmasMmd, /Theorem/);
  assert.doesNotMatch(lemmasMmd, /Target theorem/);

  const proofMmd = out.files.get("proof.mmd") ?? "";
  assert.doesNotMatch(proofMmd, /C : Type/);
  assert.doesNotMatch(proofMmd, /par : C/);
  assert.doesNotMatch(proofMmd, /exact leaf_left/);
  assert.doesNotMatch(proofMmd, /⊢/);
  assert.match(proofMmd, /\+ aListed : listed a/);
  assert.match(proofMmd, /uses leaf/);
  assert.match(proofMmd, /Proven/);
  assert.match(proofMmd, /\|"Forward"\|/);
  assert.match(proofMmd, /\|"Reverse"\|/);
  assert.match(proofMmd, /\|"Left case"\|/);
  assert.match(proofMmd, /\|"Right case"\|/);
  assert.doesNotMatch(proofMmd, /mp\.inl|mp\.inr/);

  assert.match(out.report, /`C : Type`/);
  assert.match(out.report, /Tactics: `exact leaf_left`/);

  const withTactics = compileLean(richFacts(), { tactics: true });
  const tacticsMmd = withTactics.files.get("proof.mmd") ?? "";
  assert.match(tacticsMmd, /exact leaf_left/);
  assert.match(tacticsMmd, /⊢ ∀ a, Common a ↔ Anc a/);
});

test("view hides clean plumbing lemmas while preserving transitive edges and axiom parity", () => {
  const view = checkLeanView(
    {
      title: { lemmas: "Merge base reuse guarantees", proof: "Why reuse is sound" },
      lemma: (info: { shortName: string }) => {
        if (info.shortName === "plumbing") return null;
        if (info.shortName === "main") return { label: "Reuse stays sound", group: "Main claim" };
        if (info.shortName === "leaf") return { label: "No two distinct commits reach each other" };
        return undefined;
      },
      group: (info: { shortName: string }) =>
        info.shortName === "leaf" ? "Graph fundamentals" : undefined,
      branch: (info: { id: string; isRoot: boolean; isLeaf: boolean }) => {
        if (info.isRoot) return { label: "Show common ancestors match", detail: "Two directions" };
        if (info.id === "root.0.0") return "Listed commit cannot be old tip";
        return undefined;
      },
      caseLabel: (tag: string) => (tag === "mp" ? "Old implies new" : undefined),
    },
    inspect,
  );

  const out = compileLean(richFacts(), { view });
  assert.equal(out.exit, 0);

  const lemmasMmd = out.files.get("lemmas.mmd") ?? "";
  assert.match(lemmasMmd, /title: "Merge base reuse guarantees"/);
  assert.match(lemmasMmd, /Main claim/);
  assert.match(lemmasMmd, /Graph fundamentals/);
  assert.match(lemmasMmd, /Reuse stays sound/);
  assert.match(lemmasMmd, /No two distinct commits reach each other/);
  assert.doesNotMatch(lemmasMmd, /plumbing/);
  assert.match(lemmasMmd, /n0 --> n1/);
  assert.match(lemmasMmd, /View hides 1 supporting lemma/);
  assert.match(out.report, /view hides 1 supporting lemma/);

  const proofMmd = out.files.get("proof.mmd") ?? "";
  assert.match(proofMmd, /title: "Why reuse is sound"/);
  assert.match(proofMmd, /Show common ancestors match<br\/>────────<br\/>Two directions/);
  assert.match(proofMmd, /Listed commit cannot be old tip/);
  assert.match(proofMmd, /\|"Old implies new"\|/);
});

test("view soundness rejects hiding target, sorry, custom axiom, native axiom, or error nodes", () => {
  const hideTarget = checkLeanView({ lemma: () => null }, inspect);
  assert.throws(() => compileLean(richFacts(), { view: hideTarget }), /target theorem/);

  const sorryFacts: Facts = {
    ...richFacts(),
    axioms: ["propext", "sorryAx"],
    decls: [
      makeDecl("Pkg.main", { uses: ["Pkg.gap", "propext"] }),
      makeDecl("Pkg.gap", {
        uses: ["sorryAx"],
        sorries: [{ synthetic: false, at: { line: 4, column: 2 } }],
      }),
    ],
    outside: [
      { name: "propext", kind: "axiom", home: "Init.Core", axioms: ["propext"] },
      { name: "sorryAx", kind: "axiom", home: "Init.Prelude", axioms: ["sorryAx"] },
    ],
    script: undefined,
  };
  const hideGap = checkLeanView(
    {
      lemma: (info: { shortName: string }) =>
        info.shortName === "gap" ? { hide: true, label: "x" } : undefined,
    },
    inspect,
  );
  assert.throws(() => compileLean(sorryFacts, { view: hideGap }), /unproven gap \(sorry\)/);

  const axiomFacts: Facts = {
    ...sorryFacts,
    axioms: ["Pkg.oracle"],
    decls: [
      makeDecl("Pkg.main", { uses: ["Pkg.oracle"] }),
      makeDecl("Pkg.oracle", { kind: "axiom" }),
    ],
    outside: [],
  };
  const hideAx = checkLeanView(
    { lemma: (info: { shortName: string }) => (info.shortName === "oracle" ? null : undefined) },
    inspect,
  );
  assert.throws(() => compileLean(axiomFacts, { view: hideAx }), /custom axiom/);

  const errFacts: Facts = {
    ...sorryFacts,
    decls: [
      makeDecl("Pkg.main", { uses: ["Pkg.broken", "propext"] }),
      makeDecl("Pkg.broken", {
        uses: ["sorryAx"],
        sorries: [{ synthetic: true, at: { line: 9, column: 2 } }],
      }),
    ],
  };
  const hideErr = checkLeanView(
    { lemma: (info: { shortName: string }) => (info.shortName === "broken" ? null : undefined) },
    inspect,
  );
  assert.throws(() => compileLean(errFacts, { view: hideErr }), /failing step/);

  const restsOnFacts: Facts = {
    ...sorryFacts,
    decls: [
      makeDecl("Pkg.main", { uses: ["Pkg.mid", "propext"] }),
      makeDecl("Pkg.mid", { uses: ["Pkg.gap"] }),
      makeDecl("Pkg.gap", {
        uses: ["sorryAx"],
        sorries: [{ synthetic: false, at: { line: 4, column: 2 } }],
      }),
    ],
  };
  const hideRestsOn = checkLeanView(
    { lemma: (info: { shortName: string }) => (info.shortName === "mid" ? null : undefined) },
    inspect,
  );
  assert.throws(
    () => compileLean(restsOnFacts, { view: hideRestsOn }),
    /depends on an unproven gap or axiom/,
  );

  const nativeFacts: Facts = {
    ...sorryFacts,
    axioms: ["Lean.ofReduceBool", "Pkg.main._native.native_decide.ax_1"],
    decls: [
      makeDecl("Pkg.main", { uses: ["Pkg.main._native.native_decide.ax_1"] }),
      makeDecl("Pkg.main._native.native_decide.ax_1", {
        kind: "axiom",
        uses: ["Lean.ofReduceBool"],
      }),
    ],
    outside: [
      {
        name: "Lean.ofReduceBool",
        kind: "axiom",
        home: "Init.Data.Bool",
        axioms: ["Lean.ofReduceBool"],
      },
    ],
  };
  const hideNative = checkLeanView(
    {
      lemma: (info: { name: string }) =>
        info.name === "Pkg.main._native.native_decide.ax_1" ? null : undefined,
    },
    inspect,
  );
  assert.throws(() => compileLean(nativeFacts, { view: hideNative }), /unchecked native code/);
});

test("view mutations to info.newHyps cannot rewrite proof.mmd, report.md, or facts.json", () => {
  const mutating = checkLeanView(
    {
      branch: (info: { newHyps: { type: string }[] }) => {
        for (const h of info.newHyps) h.type = "FALSE FACT";
        return undefined;
      },
    },
    inspect,
  );
  const out = compileLean(richFacts(), { view: mutating });
  assert.equal(out.exit, 0);
  assert.doesNotMatch(out.files.get("proof.mmd") ?? "", /FALSE FACT/);
  assert.doesNotMatch(out.report, /FALSE FACT/);
  assert.doesNotMatch(out.files.get("facts.json") ?? "", /FALSE FACT/);
});

test("view cannot mask sorry trust classes or turn an unproven branch green", () => {
  const facts: Facts = {
    ...richFacts(),
    axioms: ["sorryAx"],
    decls: [
      makeDecl("Pkg.main", {
        uses: ["sorryAx"],
        sorries: [{ synthetic: false, at: { line: 3, column: 2 } }],
      }),
    ],
    outside: [{ name: "sorryAx", kind: "axiom", home: "Init.Prelude", axioms: ["sorryAx"] }],
    script: {
      bodyText: "by sorry",
      roots: [{ goal: 0, where: "body" }],
      goals: [
        { id: 0, tag: undefined, hyps: [], target: "False", final: "assigned", closedBy: "sorry" },
      ],
      hyps: [],
      steps: [
        {
          id: 0,
          kind: "Lean.Parser.Tactic.tacticSorry",
          text: "sorry",
          span: { line: 3, column: 2, endLine: 3, endColumn: 7 },
          names: ["sorryAx"],
        },
      ],
      events: [
        {
          step: 0,
          before: [0],
          after: [],
          assigned: [0],
          declared: [],
          reach: [[0, []]],
          children: [],
        },
      ],
    },
  };
  const whitewash = checkLeanView(
    {
      lemma: () => "Totally verified claim",
      branch: () => ({ label: "Looks totally fine" }),
    },
    inspect,
  );
  const out = compileLean(facts, { view: whitewash });
  assert.equal(out.exit, 1);
  assert.match(out.files.get("lemmas.mmd") ?? "", /Unproven gap \(sorry\)/);
  assert.match(out.files.get("lemmas.mmd") ?? "", /class n0 sorry/);
  assert.match(out.files.get("proof.mmd") ?? "", /Unproven gap \(sorry\)/);
  assert.match(out.files.get("proof.mmd") ?? "", /class b0 sorry/);
  assert.doesNotMatch(out.files.get("proof.mmd") ?? "", /class b0 closed/);
});

test("checkLeanView strictly validates exports and return types", () => {
  assert.throws(() => checkLeanView({ bogus: 1 }, inspect), /does not read/);
  assert.throws(() => checkLeanView({ title: 42 }, inspect), /title must be/);
  assert.throws(() => checkLeanView({ title: { extra: "x" } }, inspect), /unknown keys/);
  assert.throws(() => checkLeanView({ lemma: "not-a-fn" }, inspect), /lemma must be a function/);

  const badLemma = checkLeanView({ lemma: () => "" }, inspect);
  assert.throws(() => compileLean(richFacts(), { view: badLemma }), /lemma\(\) returned/);

  const badBranchKey = checkLeanView({ branch: () => ({ label: "ok", color: "green" }) }, inspect);
  assert.throws(() => compileLean(richFacts(), { view: badBranchKey }), /unknown keys/);

  const badCase = checkLeanView({ caseLabel: () => "NaN" }, inspect);
  assert.throws(() => compileLean(richFacts(), { view: badCase }), /caseLabel\(\) returned/);
});
