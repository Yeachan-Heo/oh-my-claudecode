#!/usr/bin/env node

/**
 * PreToolUse Hook: delivery check before `git push` (stage push) and `gh pr merge` (stage merge), in Bash and in PowerShell calls.
 *
 * Off unless OMC_DELIVERY_CHECK_COMMAND is set; the switch is read before stdin, so the hook costs one process start
 * when it is off. With the switch on, the command decides each push and merge of the call, in the directory the push
 * or merge runs in. Only an accepted verdict lets the call through: exit 0. Any other verdict (pending, repair, refused),
 * a directory or push that cannot be read, and a failure of the hook itself exit 2 with the reason on stderr.
 * A Bash call is read by the git guard (git-guardrails.mjs); a PowerShell call by its own reader (delivery-powershell.mjs).
 * The here-document of a rendered team API command is report text that no shell runs, so only its command line is read.
 */

import { readStdin } from './lib/stdin.mjs';
import { MAX_TIMEOUT_S, runDeliveryCheck } from './lib/delivery-check.mjs';
import { powershellDelivery } from './lib/delivery-powershell.mjs';
import { teamApiCommandHead } from './lib/team-api-text-command.mjs';

// The time a PowerShell call may take to read; a longer reading is refused as a call that cannot be read.
const PS_READ_LIMIT_MS = 10_000;

function refuse(reason) {
  process.stderr.write(`Delivery check refused: ${reason}\n`);
  process.exit(2);
}

// A call that moves HEAD before a push or merge in the same call (the subcommands are read by the shell parser in git-guardrails, so a commit
// message that names push is not one, and the body of a heredoc that another command reads is one): the check reads the revision the call starts on, so the revision pushed may not be the one
// checked. Such a call is refused; the push goes in its own call.
function headMovesBeforeDelivery(command, guard) {
  const stages = guard.parsedDeliveryStages(command);
  const firstMove = stages.indexOf('head');
  return firstMove !== -1 && stages.slice(firstMove + 1).some((stage) => stage !== 'head');
}

// One check per push or merge of the command, each with its directory. A push or merge the readings cannot place (a label the parser does not
// know, on a text with push or merge) may be any push: it has no known directory, so it is refused as unread.
function checksFor(command, cwd, guard) {
  const checks = guard.deliveryTargets(command, cwd);
  const known = new Set([...Object.values(guard.LABELS), guard.MERGE_LABEL]);
  const unknown = guard.commandLabels(command).filter((label) => !known.has(label));
  // A label the parser does not know, on a text with push or merge, may be any push: it is refused as unread. An alias label (a wrapper that reads an alias
  // the guard cannot read) is refused as an alias, whatever the words name.
  if (unknown.includes(guard.ALIAS_LABEL)) checks.push({ stage: 'push', dir: cwd, targetUncertain: true, unread: true, alias: true });
  else if (unknown.length > 0 && (command.includes('push') || command.includes('merge'))) {
    checks.push({ stage: 'push', dir: cwd, targetUncertain: true, unread: true });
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

  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  let checks;
  let headMoves;
  if (payload.tool_name === 'PowerShell') {
    const readDeadlineMs = Date.now() + PS_READ_LIMIT_MS;
    const checkReadTime = () => {
      if (Date.now() > readDeadlineMs) throw new RangeError('reading it takes too long');
    };
    ({ checks, headMoves } = powershellDelivery(command, cwd, checkReadTime));
  } else {
    const guard = await import('./git-guardrails.mjs');
    const read = payload.tool_name === 'Bash' ? teamApiCommandHead(command) : command;
    checks = checksFor(read, cwd, guard);
    // A call that runs an alias the check cannot read is refused whatever else it names: the push or merge behind the alias is not known.
    if (checks.some((check) => check.alias)) {
      refuse('the command uses a git alias that cannot be read; write the git or gh command itself, not through an alias, in its own call');
    }
    headMoves = headMovesBeforeDelivery(read, guard);
  }
  if (headMoves) {
    refuse('the call changes HEAD before its push or merge; run the push or merge in a separate call, after the change');
  }

  // One budget for every check of this call: the checks run one after another, so each one gets what the earlier ones left.
  const deadlineMs = Date.now() + MAX_TIMEOUT_S * 1000;
  const checked = new Set();
  for (const { stage, dir, targetUncertain, unread, why } of checks) {
    if (unread) refuse(`the ${stage} cannot be read${why ? `: ${why}` : ''}; write it as a plain command in its own call`);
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
} catch (error) {
  // With the switch on, a failure of the hook must not let a push or merge through. With the switch off the hook does nothing.
  if (process.env.OMC_DELIVERY_CHECK_COMMAND) refuse(error instanceof RangeError ? `the command cannot be read: ${error.message}` : 'the delivery check hook failed');
  process.exit(0);
}
