// Copyright (c) 2026 Lauren Tan. MIT; see ../lean/ir.ts.
// Source: pstack c6a1d764ee9eb0308ee099e17c04e566c76128b9, skills/statechart/scripts/test/lean-render.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeText, renderFlow } from "../lean/backends/mermaid.ts";
import type { Flow, FlowShape } from "../lean/ir.ts";

const hostile = [
  "-->", "-.->", "==>", "[[", "]]", "{{", "}}", "([", "])", "---", "--", "%%",
  '%%{init: {"securityLevel":"loose"}}%%', '"', "'", "`", "|>", "|", "\\", "\n",
  "<br>", "<br/>", "<b>bold</b>", "&lt;", "&amp;", "#59;", "#35;", "#quot;",
  "ﬂ°", "¶ß", "ﬂ°°65¶ß", "\0", "\r\n", "\t", "end", "subgraph", "classDef",
  "class", "style", "click", "direction LR", "⊢ ∀ x ∈ s, x ∉ t ∧ (α → β ↔ γ)",
  "x₁ + y₂ ≤ z₀ ≠ 0", "⟨a, b⟩ · ▸ ×3 … ────────",
];
const shapes: readonly FlowShape[] = ["box", "round", "hexagon", "circle", "stub"];

test("encodeText prevents label text from injecting Mermaid statements", () => {
  for (const raw of hostile) {
    const encoded = encodeText(raw);
    assert.doesNotMatch(encoded, /--|\[\[|\]\]|[\r\n\0"<>]|[ﬂ°¶ß]/, raw);
    assert.equal(encoded, encodeText(raw));
  }
});

test("all Lean shapes preserve marked nodes and deterministic escaped labels without installing a renderer", () => {
  for (const label of hostile) {
    const flow: Flow = {
      title: label,
      nodes: shapes.map((shape, i) => ({
        id: `n${i}`, shape, lines: [label, "second line"], classes: i === 1 ? ["sorry"] : ["target"],
      })),
      edges: [{ from: "n0", to: "n1", label, dotted: false, thick: true }],
      groups: [{ title: label, nodes: ["n0", "n1"] }],
      legend: [{ text: "Uses sorry", cls: "sorry" }],
    };
    const text = renderFlow(flow);
    assert.equal(text, renderFlow(flow));
    assert.match(text, /^flowchart TD/m);
    assert.match(text, /^ {2}class n1 sorry$/m);
    assert.match(text, /n0 ==>/);
    assert.doesNotMatch(text, /[ﬂ°¶ß\0]/);
    for (let i = 0; i < shapes.length; i++)
      assert.match(text, new RegExp(`^ {2,4}n${i}[\\[({]`, "m"));
  }
});
