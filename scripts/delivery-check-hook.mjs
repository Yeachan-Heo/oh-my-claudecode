#!/usr/bin/env node

/**
 * PreToolUse Hook: delivery check before `git push` (stage push) and `gh pr merge` (stage merge).
 *
 * Off unless OMC_DELIVERY_CHECK_COMMAND is set; the switch is read before stdin, so the hook costs one process start
 * when it is off. With the switch on, the command decides each push and merge of the call, in the directory the push
 * or merge runs in. Only an accepted verdict lets the call through: exit 0. Any other verdict (pending, repair, refused),
 * a directory that cannot be read, and a failure of the hook itself exit 2 with the reason on stderr.
 */

import { readStdin } from './lib/stdin.mjs';
import { MAX_TIMEOUT_S, runDeliveryCheck } from './lib/delivery-check.mjs';

function refuse(reason) {
  process.stderr.write(`Delivery check refused: ${reason}\n`);
  process.exit(2);
}

// A command that moves HEAD (commit, merge, rebase, reset, checkout, switch, cherry-pick, pull) before a push or merge in the same call: the check
// reads the revision the call starts on, so the revision pushed may not be the one checked. Such a call is refused; the push goes in its own call.
const HEAD_MOVE = /\bgit\b[^&|;()\n]*?\s(?:commit|merge|rebase|reset|checkout|switch|cherry-pick|pull)(?![\w-])/g;
const DELIVERY = /\bgit\b[^&|;()\n]*?\spush(?![\w-])|\bgh\b[^&|;()\n]*?\smerge(?![\w-])/g;
function headMovesBeforeDelivery(command) {
  const moves = [...command.matchAll(HEAD_MOVE)].map((match) => match.index);
  const deliveries = [...command.matchAll(DELIVERY)].map((match) => match.index);
  return moves.length > 0 && deliveries.length > 0 && moves[0] < deliveries.at(-1);
}

// One check per push or merge of the command, each with its directory. A push the parser could not read (a label it does not know, on a text
// with push) may be any push: its directory is not known, so it is refused.
function checksFor(command, cwd, guard) {
  const checks = guard.deliveryTargets(command, cwd);
  const known = new Set([...Object.values(guard.LABELS), guard.MERGE_LABEL]);
  if ((command.includes('push') || command.includes('merge')) && guard.commandLabels(command).some((label) => !known.has(label))) {
    checks.push({ stage: 'push', dir: cwd, targetUncertain: true });
  }
  return checks;
}

async function main() {
  if (!process.env.OMC_DELIVERY_CHECK_COMMAND) process.exit(0);

  const raw = await readStdin(3000);
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    refuse('the hook payload cannot be read');
  }
  const command = typeof payload?.tool_input?.command === 'string' ? payload.tool_input.command : '';
  if (!command) process.exit(0);
  if (headMovesBeforeDelivery(command)) {
    refuse('the call changes HEAD before its push or merge; run the push or merge in a separate call, after the change');
  }

  const guard = await import('./git-guardrails.mjs');
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  // One budget for every check of this call: the checks run one after another, so each one gets what the earlier ones left.
  const deadlineMs = Date.now() + MAX_TIMEOUT_S * 1000;
  const checked = new Set();
  for (const { stage, dir, targetUncertain } of checksFor(command, cwd, guard)) {
    if (targetUncertain) refuse(`the directory of the ${stage} cannot be read; run it from the repository it targets`);
    const key = `${stage}\0${dir}`;
    if (checked.has(key)) continue;
    checked.add(key);
    const { verdict, reason } = runDeliveryCheck({ stage, cwd: dir, args: [command], env: process.env, deadlineMs });
    if (verdict !== 'accepted') {
      process.stderr.write(`Delivery check ${verdict}: ${reason}\n`);
      process.exit(2);
    }
  }
  process.exit(0);
}

try {
  await main();
} catch {
  // With the switch on, a failure of the hook must not let a push or merge through. With the switch off the hook does nothing.
  if (process.env.OMC_DELIVERY_CHECK_COMMAND) refuse('the delivery check hook failed');
  process.exit(0);
}
