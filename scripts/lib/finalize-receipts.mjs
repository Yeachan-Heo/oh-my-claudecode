// Receipts of the finalize gate: one JSON file per finalize command under <omcRoot>/finalize/receipts/.
// A receipt is valid only for the commit it was produced on and only while the working tree outside the state
// directory is clean. Git calls are bounded (3 s); commands run in their own process group under a time limit.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';

const GIT_TIMEOUT_MS = 3000;
const DEFAULT_TIMEOUT_SEC = 600;

export function receiptsDir(omcRoot) {
  return join(omcRoot, 'finalize', 'receipts');
}

function receiptFile(omcRoot, name) {
  return join(receiptsDir(omcRoot), `${name}.json`);
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/** The commit of HEAD, or null without a commit or outside a repository. */
export function gitHead(cwd) {
  return git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])?.trim() || null;
}

/** The branch name of HEAD, or null when HEAD is detached. */
export function gitBranch(cwd) {
  return git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'])?.trim() || null;
}

/** True when nothing is changed, staged or untracked outside the state directory. */
export function workingTreeClean(cwd, omcRoot) {
  const top = git(cwd, ['rev-parse', '--show-toplevel'])?.trim();
  if (!top) return false;
  const rel = relative(top, omcRoot);
  const exclude = rel && !rel.startsWith('..') && !isAbsolute(rel) ? [`:(exclude)${rel}`] : [];
  const status = git(top, ['status', '--porcelain', '--untracked-files=all', '--', '.', ...exclude]);
  return status !== null && status.trim() === '';
}

export function readReceipt(omcRoot, name) {
  const file = receiptFile(omcRoot, name);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeReceipt(omcRoot, receipt) {
  mkdirSync(receiptsDir(omcRoot), { recursive: true });
  writeFileSync(receiptFile(omcRoot, receipt.name), `${JSON.stringify(receipt, null, 2)}\n`);
}

function readJsonFile(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The open pull request seen for HEAD: { head, number, state }. Written by the network check, read by the hook. */
export function readPrReceipt(omcRoot) {
  return readJsonFile(join(omcRoot, 'finalize', 'pr.json'));
}

export function writePrReceipt(omcRoot, receipt) {
  mkdirSync(join(omcRoot, 'finalize'), { recursive: true });
  writeFileSync(join(omcRoot, 'finalize', 'pr.json'), `${JSON.stringify(receipt, null, 2)}\n`);
}

/** The latest review verdict for a commit: { head, verdict, evidence, source, kind, at }. */
export function readReview(omcRoot) {
  return readJsonFile(join(omcRoot, 'finalize', 'review.json'));
}

/**
 * Records a review verdict for HEAD. APPROVE is an approval; any other verdict is kept as a review-failure so that a
 * later check reports it instead of finding no review at all.
 */
export function recordReview(omcRoot, { head, verdict, evidence, source }) {
  mkdirSync(join(omcRoot, 'finalize'), { recursive: true });
  const receipt = {
    head,
    verdict,
    evidence,
    source,
    kind: verdict === 'APPROVE' ? 'approval' : 'review-failure',
    at: new Date().toISOString(),
  };
  writeFileSync(join(omcRoot, 'finalize', 'review.json'), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

/**
 * Records a receipt for a finalize command that a verified CI run passed on this commit. No command runs here; the
 * receipt names the CI run in `runId`.
 */
export function recordCiReceipt(omcRoot, { name, lane, head, runId }) {
  const receipt = { name, lane: lane ?? null, head, exitCode: 0, timedOut: false, at: new Date().toISOString(), source: 'ci-evidence', runId };
  writeReceipt(omcRoot, receipt);
  return receipt;
}

/** A receipt is valid when its command passed on the current HEAD and the working tree is clean. */
export function isReceiptValid(receipt, { cwd, omcRoot }) {
  if (!receipt || receipt.timedOut || receipt.exitCode !== 0) return false;
  const head = gitHead(cwd);
  if (!head || receipt.head !== head) return false;
  return workingTreeClean(cwd, omcRoot);
}

/**
 * Runs one finalize command with `bash -lc` in its own process group. On the time limit the whole group is killed and
 * the receipt records `timedOut`. The receipt is written in both cases and returned.
 */
export function runCheck(command, { cwd, omcRoot }) {
  const head = gitHead(cwd);
  const timeoutMs = Math.round((command.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000);
  return new Promise((resolve) => {
    let timedOut = false;
    let settled = false;
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const receipt = {
        name: command.name,
        lane: command.lane ?? null,
        head,
        exitCode,
        timedOut,
        at: new Date().toISOString(),
      };
      writeReceipt(omcRoot, receipt);
      resolve(receipt);
    };
    const child = spawn('bash', ['-lc', command.run], { cwd, detached: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group already exited.
      }
    }, timeoutMs);
    child.on('error', () => finish(null));
    child.on('exit', (code) => finish(timedOut ? null : code));
  });
}

