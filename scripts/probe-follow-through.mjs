#!/usr/bin/env node

/**
 * Owner probe for the follow-through answer contract (OMC_FOLLOW_THROUGH). Runs the eval samples through the real
 * `claude -p` with the owner's own login, then prints the answers and the precision and recall they reach.
 * Nothing is written to the ledger. Run after `npm run build`:
 *
 *   node scripts/probe-follow-through.mjs
 */

/* global console, process, URL */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// Loaded at run time from the built output: a literal import of a dist module would make the inventory graph
// (scripts/generate-inventory-graph.mjs) report an edge to a file that is not tracked in git.
const { evaluate, loadSamples } = await import(
  new URL("../dist/features/commitments/eval.js", import.meta.url).href
);
const { buildPrompt, runClaude } = await import(
  new URL("../dist/features/commitments/scan.js", import.meta.url).href
);

const fixture = fileURLToPath(
  new URL("../src/features/commitments/__tests__/fixtures/eval-samples.json", import.meta.url),
);
const samples = loadSamples(readFileSync(fixture, "utf8"));

const live = [];
for (const [index, sample] of samples.entries()) {
  const modelOutput = await runClaude(buildPrompt(sample.messages));
  console.log(`sample ${index + 1}: ${modelOutput.trim()}`);
  live.push({ ...sample, modelOutput });
}

console.log(JSON.stringify(evaluate(live), null, 2));
process.exitCode = 0;
