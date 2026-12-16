/*
SPDX-License-Identifier: MIT
Copyright (c) 2026 Lauren Tan
Adapted for native OMC from pstack at c6a1d764ee9eb0308ee099e17c04e566c76128b9.
Source: skills/statechart/scripts/lean/passes/blocks.ts
The MIT license is reproduced in ir.ts.
*/
import type { Block, GoalId, ProofTree, RootBlock, StepId } from "../ir.ts";

export function buildBlocks(tree: ProofTree): RootBlock[] {
  const buildFrom = (entry: GoalId): Block => {
    const steps: StepId[] = [];
    let cur = entry;
    let into: Block[] = [];

    for (;;) {
      const close = tree.closes.get(cur);
      if (!close) break;
      steps.push(close.step);
      if (close.opens.length === 0) break;
      if (close.opens.length === 1) {
        cur = close.opens[0];
        continue;
      }
      into = close.opens.map((childGoal) => buildFrom(childGoal));
      break;
    }

    return {
      entry,
      steps,
      inlined: new Map(),
      errorLabel: undefined,
      last: cur,
      into,
      marks: new Set(),
    };
  };

  return tree.roots.map((root) => ({
    root,
    block: buildFrom(root.goal),
  }));
}
