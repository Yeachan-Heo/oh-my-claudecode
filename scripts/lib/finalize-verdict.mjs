// Verdict of the finalize gate for the current HEAD. The CLI asks with network access (gh for the pull request);
// the Stop hook reads receipts only. Both return the same verdict for the same receipts.
//   COMPLETE                     every selected command has a valid receipt, and every required condition holds
//   BLOCKED                      reasons lists what is missing
//   OWNER_CONFIRMATION_REQUIRED  the review receipt for HEAD asks for an owner decision (not a success)
//   NOT_CONFIGURED               the project has no finalize commands
import { execFileSync } from 'node:child_process';
import {
  gitBranch,
  gitHead,
  isReceiptValid,
  readPrReceipt,
  readReceipt,
  readReview,
  workingTreeClean,
  writePrReceipt,
} from './finalize-receipts.mjs';

const GH_TIMEOUT_MS = 20000;

function verdict(name, reasons = [], missing = []) {
  return { verdict: name, reasons, missing };
}

/** Command receipts that do not satisfy the gate, as { name, reason }. */
export function missingCommandReceipts(cwd, omcRoot, commands, lanes) {
  const head = gitHead(cwd);
  const selected = lanes ? commands.filter((command) => lanes.includes(command.lane)) : commands;
  const missing = [];
  for (const command of selected) {
    const receipt = readReceipt(omcRoot, command.name);
    if (isReceiptValid(receipt, { cwd, omcRoot })) continue;
    const failed = receipt && receipt.head === head && (receipt.timedOut || receipt.exitCode !== 0);
    const reason = failed
      ? `command ${command.name} failed (${receipt.timedOut ? 'timeout' : `exit ${receipt.exitCode}`})`
      : `command ${command.name} has no valid receipt for HEAD (run omc finalize run)`;
    missing.push({ name: command.name, reason });
  }
  return missing;
}

function queryOpenPr(cwd) {
  try {
    const out = execFileSync('gh', ['pr', 'view', '--json', 'number,state,headRefOid'], {
      cwd,
      encoding: 'utf8',
      timeout: GH_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return JSON.parse(out);
  } catch {
    return null;
  }
}

function pullRequestReasons(cwd, omcRoot, head, network) {
  if (!network) {
    const receipt = readPrReceipt(omcRoot);
    if (receipt && receipt.head === head && receipt.state === 'OPEN') return [];
    return ['no open pull request receipt for HEAD (run omc finalize check with gh available)'];
  }
  const pr = queryOpenPr(cwd);
  if (!pr || typeof pr.number !== 'number') return ['no pull request for this branch (gh pr view failed)'];
  if (pr.headRefOid !== head) return [`pull request #${pr.number} points at ${String(pr.headRefOid).slice(0, 12)}, not HEAD`];
  if (pr.state !== 'OPEN') return [`pull request #${pr.number} is ${pr.state}, not open`];
  writePrReceipt(omcRoot, { head, number: pr.number, state: pr.state, at: new Date().toISOString() });
  return [];
}

/**
 * The verdict for HEAD. `lanes` limits the commands to those whose `lane` is listed; without it every command counts.
 * `network: false` reads the pull request receipt instead of calling gh.
 */
export function evaluateFinalize(cwd, { omcRoot, config, lanes, network = true } = {}) {
  const commands = config?.commands ?? [];
  if (commands.length === 0) return verdict('NOT_CONFIGURED', ['no finalize commands are configured']);
  const head = gitHead(cwd);
  const reasons = [];
  if (!head) reasons.push('the repository has no commit');
  if (!gitBranch(cwd)) reasons.push('HEAD is detached; check out a branch');
  if (head && !workingTreeClean(cwd, omcRoot)) reasons.push('the working tree has uncommitted changes outside the state directory');
  const selected = lanes ? commands.filter((command) => lanes.includes(command.lane)) : commands;
  if (lanes && selected.length === 0) reasons.push(`no finalize command covers lanes ${lanes.join(', ')}`);
  const missing = missingCommandReceipts(cwd, omcRoot, commands, lanes);
  reasons.push(...missing.map((entry) => entry.reason));
  if (config.requirePr) reasons.push(...pullRequestReasons(cwd, omcRoot, head, network));

  const review = readReview(omcRoot);
  const reviewForHead = review && review.head === head ? review : null;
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
