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
import { evaluate, loadSamples } from "../dist/features/commitments/eval.js";
import { buildPrompt, runClaude } from "../dist/features/commitments/scan.js";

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
