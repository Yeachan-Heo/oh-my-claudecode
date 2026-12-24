/*
SPDX-License-Identifier: MIT
Copyright (c) 2026 Lauren Tan
Adapted for native OMC from pstack at c6a1d764ee9eb0308ee099e17c04e566c76128b9.
Source: skills/statechart/scripts/lean/passes/check.ts
The MIT license is reproduced in ir.ts.
*/
import {
  byText,
  type Facts,
  type Goal,
  type GoalId,
  type LemmaGraph,
  type ProofTree,
  type Script,
  type Span,
  FORMAT_VERSION,
  SUPPORTED_LEAN,
  placeLeq,
} from "../ir.ts";

export function checkFactsIdentity(facts: Facts, expected?: { file: string; theorem: string }): void {
  const fail = (message: string): never => { throw new Error(`Facts invariant failed: ${message}.`); };
  if (facts.format !== FORMAT_VERSION) fail(`unsupported format ${facts.format}`);
  if (facts.lean !== SUPPORTED_LEAN) fail(`Lean version ${facts.lean} is not ${SUPPORTED_LEAN}`);
  const text = (value: string, label: string) => {
    if (!value.trim() || value.includes("\0")) fail(`${label} must be a non-empty identity`);
  };
  text(facts.file, "file");
  text(facts.module, "module");
  text(facts.target, "target");
  const unique = <T>(items: readonly T[], label: string): Set<T> => {
    const set = new Set(items);
    if (set.size !== items.length) fail(`duplicate ${label}`);
    return set;
  };
  unique(facts.decls.map((decl) => decl.name), "declaration name");
  const names = unique([...facts.decls, ...facts.outside].map((decl) => decl.name), "declaration/outside name");
  for (const name of names) text(name, "declaration name");
  unique(facts.axioms, "axiom");
  const target = facts.decls.find((decl) => decl.name === facts.target);
  if (!target || !target.visible || !["theorem", "axiom"].includes(target.kind))
    fail(`target ${facts.target} must be one visible theorem or axiom declaration`);
  if (target!.module !== facts.module) fail("target module disagrees with facts module");
  if (expected) {
    const normalized = (file: string) => file.replaceAll("\\", "/").replace(/^\.\//, "");
    if (normalized(facts.file) !== normalized(expected.file)) fail("extracted file does not match requested file");
    const matches = [target!.name, target!.userName].some((name) =>
      name === expected.theorem || name.endsWith(`.${expected.theorem}`));
    if (!matches) fail(`extracted target ${facts.target} does not match requested theorem ${expected.theorem}`);
  }
  const integer = (value: number, label: string) => {
    if (!Number.isSafeInteger(value) || value < 0) fail(`${label} must be a non-negative safe integer`);
  };
  const place = (at: { line: number; column: number }) => {
    integer(at.line, "line"); integer(at.column, "column");
    if (at.line === 0) fail("line must start at 1");
  };
  const span = (at: Span) => {
    place(at); place({ line: at.endLine, column: at.endColumn });
    if (!placeLeq(at, { line: at.endLine, column: at.endColumn })) fail("reversed source span");
  };
  span(facts.targetSpan);
  for (const decl of facts.decls) {
    text(decl.userName, "userName"); text(decl.module, "declaration module");
    if (decl.line !== undefined) { integer(decl.line, "declaration line"); if (!decl.line) fail("line must start at 1"); }
    for (const sorry of decl.sorries) if (sorry.at) place(sorry.at);
  }
  for (const message of facts.messages) place(message.at);
  const script = facts.script;
  if (!script) return;
  const goals = unique(script.goals.map((goal) => goal.id), "goal id");
  const steps = unique(script.steps.map((step) => step.id), "step id");
  if (script.roots.length === 0) fail("a tactic script must have a root");
  unique(script.roots.map((root) => root.goal), "root goal");
  const goalRef = (id: number) => { if (!goals.has(id)) fail(`unknown goal ${id}`); };
  for (const goal of script.goals) {
    integer(goal.id, "goal id");
    unique(goal.hyps, "hypothesis index");
    for (const hyp of goal.hyps) {
      integer(hyp, "hypothesis index");
      if (hyp >= script.hyps.length) fail(`unknown hypothesis ${hyp}`);
    }
    if ((goal.final === "assigned") !== (goal.closedBy !== undefined))
      fail(`goal ${goal.id} final state disagrees with closedBy`);
  }
  for (const root of script.roots) goalRef(root.goal);
  for (const step of script.steps) { integer(step.id, "step id"); span(step.span); }
  const seenEvents = new Set<number>();
  const walk = (events: Script["events"], depth: number) => {
    if (depth > 512) fail("tactic event nesting exceeds 512");
    for (const event of events) {
      if (!steps.has(event.step)) fail(`unknown step ${event.step}`);
      if (seenEvents.has(event.step)) fail(`duplicate event for step ${event.step}`);
      seenEvents.add(event.step);
      for (const ids of [event.before, event.after, event.assigned, event.declared]) {
        unique(ids, "event goal"); for (const id of ids) goalRef(id);
      }
      unique(event.reach.map(([id]) => id), "reach goal");
      for (const [id, children] of event.reach) {
        goalRef(id); unique(children, "reached goal"); for (const child of children) goalRef(child);
      }
      walk(event.children, depth + 1);
    }
  };
  walk(script.events, 0);
}

export function checkAxioms(input: { facts: Facts; graph: LemmaGraph }): void {
  const { facts, graph } = input;
  const drawn = new Set<string>();
  const seen = new Set<string>();
  const stack = [graph.target];

  while (stack.length > 0) {
    const name = stack.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const lemma = graph.lemmas.get(name);
    if (!lemma) continue;
    if (lemma.decl.kind === "axiom") drawn.add(lemma.decl.name);
    for (const ax of lemma.axioms) drawn.add(ax);
    for (const edge of lemma.to) stack.push(edge.name);
  }

  const expected = new Set(facts.axioms);
  const missing = [...expected].filter((ax) => !drawn.has(ax)).sort(byText);
  const extra = [...drawn].filter((ax) => !expected.has(ax)).sort(byText);
  if (missing.length > 0 || extra.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing [${missing.join(", ")}]`);
    if (extra.length > 0) parts.push(`extra [${extra.join(", ")}]`);
    throw new Error(
      `Axiom check failed for ${facts.target}: drawn lemma graph disagrees with Lean.collectAxioms (${parts.join("; ")}).`,
    );
  }
}

export function checkTree(input: { script: Script; tree: ProofTree }): void {
  const { script, tree } = input;
  const goalById = new Map<GoalId, Goal>();
  for (const g of script.goals) goalById.set(g.id, g);

  const steps = new Set(script.steps.map((step) => step.id));
  if (JSON.stringify(tree.roots) !== JSON.stringify(script.roots))
    throw new Error("Proof tree check failed: tree roots disagree with script roots.");
  const parentOf = new Map<GoalId, GoalId | "root">();
  const visiting = new Set<GoalId>();

  const walk = (gid: GoalId, parent: GoalId | "root"): void => {
    const goal = goalById.get(gid);
    if (!goal) throw new Error(`Proof tree check failed: unknown goal ${gid}.`);
    if (goal.final === "gone") {
      throw new Error(
        `Proof tree check failed: reachable goal ${gid} is gone in the root MetavarContext.`,
      );
    }
    if (visiting.has(gid)) {
      throw new Error(`Proof tree check failed: cycle through goal ${gid}.`);
    }
    const existing = parentOf.get(gid);
    if (existing !== undefined) {
      throw new Error(
        `Proof tree check failed: goal ${gid} has multiple parents (${String(existing)} and ${String(parent)}).`,
      );
    }
    parentOf.set(gid, parent);

    const close = tree.closes.get(gid);
    if (close) {
      if (!steps.has(close.step))
        throw new Error(`Proof tree check failed: unknown closing step ${close.step}.`);
      if (goal.final === "open") {
        throw new Error(
          `Proof tree check failed: goal ${gid} is closed by step ${close.step} but remains open in the root MetavarContext.`,
        );
      }
      visiting.add(gid);
      for (const child of close.opens) walk(child, gid);
      visiting.delete(gid);
    } else if (goal.final === "assigned" && goal.closedBy === "proof") {
      throw new Error(
        `Proof tree check failed: leaf goal ${gid} is proved in the root MetavarContext but has no closing step.`,
      );
    }
  };

  for (const root of tree.roots) walk(root.goal, "root");
  for (const [gid, close] of tree.closes) {
    if (!goalById.has(gid) || !steps.has(close.step))
      throw new Error(`Proof tree check failed: unknown goal or step in close for ${gid}.`);
    if (!parentOf.has(gid))
      throw new Error(`Proof tree check failed: closing step for unreachable goal ${gid}.`);
  }
  for (const goal of script.goals)
    if (goal.final !== "gone" && !parentOf.has(goal.id))
      throw new Error(`Proof tree check failed: non-gone goal ${goal.id} is unreachable from the roots.`);
}
