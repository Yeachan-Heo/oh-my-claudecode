// Verdict of the finalize gate for the current HEAD. The CLI asks with network access (gh for the pull request);
// the Stop hook reads receipts only. Both return the same verdict for the same receipts.
//   COMPLETE                     every required command has a valid receipt, and every required condition holds
//   BLOCKED                      reasons lists what is missing
//   OWNER_CONFIRMATION_REQUIRED  the review receipt for HEAD asks for an owner decision (not a success)
//   NOT_CONFIGURED               the project has no finalize commands
import { execFileSync } from 'node:child_process';
import {
  childEnv,
  clearPrReceipt,
  commandProblems,
  gitBranch,
  isReceiptValid,
  readPrReceipt,
  readReceipt,
  readReview,
  repoState,
  writePrReceipt,
} from './finalize-receipts.mjs';
import { finalizeSectionProblems } from './finalize-config.mjs';

const GH_TIMEOUT_MS = 20000;

function verdict(name, reasons = [], missing = []) {
  return { verdict: name, reasons, missing };
}

/**
 * Command receipts that do not satisfy the gate, as { name, reason }. An entry that cannot run is reported first, by its
 * problem. `state` is the repoState of the evaluation. A command without a lane is always required; a laned command is
 * required when its lane is listed in `lanes` (or `lanes` is absent).
 */
export function missingCommandReceipts(state, commands, lanes) {
  const missing = commandProblems(commands).map((problem) => ({ name: String(problem.name ?? 'unnamed'), reason: problem.reason }));
  commands.forEach((command, index) => {
    if (commandProblems([command]).length > 0 || (command.lane != null && lanes && !lanes.includes(command.lane))) return;
    const receipt = readReceipt(state.dir, command.name);
    if (isReceiptValid(receipt, state, command)) return;
    const failed = receipt && receipt.head === state.head && (receipt.timedOut || receipt.exitCode !== 0);
    const reason = failed
      ? `command ${command.name} failed (${receipt.timedOut ? 'timeout' : `exit ${receipt.exitCode}`})`
      : `command ${command.name} has no valid receipt for HEAD (run omc finalize run)`;
    missing.push({ name: command.name, reason });
  });
  return missing;
}

function queryOpenPr(cwd) {
  try {
    const out = execFileSync('gh', ['pr', 'view', '--json', 'number,state,headRefOid'], {
      cwd,
      encoding: 'utf8',
      timeout: GH_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: childEnv(),
    });
    return JSON.parse(out);
  } catch {
    return null;
  }
}

// The reason why a pull request answer is not an open PR at HEAD, or null when it is one.
function openPrProblem(pr, head) {
  if (!pr || typeof pr.number !== 'number') return 'no pull request for this branch (gh pr view failed)';
  if (pr.headRefOid !== head) return `pull request #${pr.number} points at ${String(pr.headRefOid).slice(0, 12)}, not HEAD`;
  if (pr.state !== 'OPEN') return `pull request #${pr.number} is ${pr.state}, not open`;
  return null;
}

// The network check writes the PR receipt only for an open PR at HEAD. Any other answer clears it, so the hook (which reads
// receipts only) cannot keep completing on a PR that was closed, merged, moved or could not be checked.
function pullRequestReasons(cwd, state, network) {
  if (!network) {
    const receipt = readPrReceipt(state.dir);
    if (receipt && receipt.head === state.head && receipt.state === 'OPEN') return [];
    return ['no open pull request receipt for HEAD (run omc finalize check with gh available)'];
  }
  const pr = queryOpenPr(cwd);
  const problem = openPrProblem(pr, state.head);
  if (problem) {
    clearPrReceipt(state.dir);
    return [problem];
  }
  writePrReceipt(state.dir, { head: state.head, number: pr.number, state: pr.state, at: new Date().toISOString() });
  return [];
}

/**
 * The verdict for HEAD. `lanes` limits the laned commands to those whose `lane` is listed; a command without a lane is
 * always required. Without `lanes` every command counts. `network: false` reads the pull request receipt instead of calling gh.
 */
export function evaluateFinalize(cwd, { omcRoot, config, lanes, network = true } = {}) {
  if (config === undefined || config === null) return verdict('NOT_CONFIGURED', ['no finalize commands are configured']);
  // A section that is present but malformed blocks; it is never read as the absence of a section.
  const problems = finalizeSectionProblems(config);
  if (problems.length > 0) return verdict('BLOCKED', problems);
  const commands = config.commands ?? [];
  if (commands.length === 0) return verdict('NOT_CONFIGURED', ['no finalize commands are configured']);
  const state = repoState(cwd, omcRoot);
  const reasons = [];
  if (!state.head) reasons.push('the repository has no commit');
  if (!gitBranch(cwd)) reasons.push('HEAD is detached; check out a branch');
  if (state.head && !state.clean) reasons.push('the working tree has uncommitted changes outside the state directory');
  const selected = lanes ? commands.filter((command) => command?.lane == null || lanes.includes(command.lane)) : commands;
  if (lanes && selected.length === 0) reasons.push(`no finalize command covers lanes ${lanes.join(', ')}`);
  const missing = missingCommandReceipts(state, commands, lanes);
  reasons.push(...missing.map((entry) => entry.reason));
  if (config.requirePr) reasons.push(...pullRequestReasons(cwd, state, network));

  const review = readReview(state.dir);
  const reviewForHead = review && review.head === state.head ? review : null;
  const ownerConfirmation = reviewForHead?.verdict === 'OWNER_CONFIRMATION_REQUIRED';
  if (config.requireReview && !ownerConfirmation && reviewForHead?.verdict !== 'APPROVE') {
    reasons.push(reviewForHead ? `review verdict ${reviewForHead.verdict} is not approving` : 'no review receipt for HEAD');
  }

  if (reasons.length > 0) return verdict('BLOCKED', reasons, missing.map((entry) => entry.name));
  if (ownerConfirmation) return verdict('OWNER_CONFIRMATION_REQUIRED', ['the review asks for an owner decision']);
  return verdict('COMPLETE');
}

/** The hook variant: the same verdict from receipts, with no network call. */
export function evaluateFinalizeFromReceipts(cwd, options = {}) {
  return evaluateFinalize(cwd, { ...options, network: false });
}
