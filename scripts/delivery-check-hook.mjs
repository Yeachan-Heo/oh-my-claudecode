#!/usr/bin/env node

/**
 * PreToolUse Hook: delivery check before `git push` (stage push) and `gh pr merge` (stage merge).
 *
 * Off unless OMC_DELIVERY_CHECK_COMMAND is set; the switch is read before stdin, so the hook costs one process start
 * when it is off. With the switch on, the command decides the stage. Only an accepted verdict lets the call through:
 * exit 0. Any other verdict (pending, repair, refused) exits 2 with the verdict and its reason on stderr.
 */

import { readStdin } from './lib/stdin.mjs';
import { runDeliveryCheck } from './lib/delivery-check.mjs';

function stageFor(command, { commandLabels, LABELS, MERGE_LABEL }) {
  const labels = commandLabels(command);
  if (labels.includes(LABELS.push)) return 'push';
  if (labels.includes(MERGE_LABEL)) return 'merge';
  // A label the parser could not read (too deep, ambiguous, undecoded) on a text with push may hide a push: check it.
  const known = new Set([...Object.values(LABELS), MERGE_LABEL]);
  if (command.includes('push') && labels.some((label) => !known.has(label))) return 'push';
  return null;
}

async function main() {
  if (!process.env.OMC_DELIVERY_CHECK_COMMAND) process.exit(0);

  const raw = await readStdin(3000);
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  const command = typeof payload?.tool_input?.command === 'string' ? payload.tool_input.command : '';
  if (!command) process.exit(0);

  const guard = await import('./git-guardrails.mjs');
  const stage = stageFor(command, guard);
  if (!stage) process.exit(0);

  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const { verdict, reason } = runDeliveryCheck({ stage, cwd, args: [command], env: process.env });
  if (verdict === 'accepted') process.exit(0);

  process.stderr.write(`Delivery check ${verdict}: ${reason}\n`);
  process.exit(2);
}

await main();
