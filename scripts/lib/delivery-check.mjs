/**
 * Delivery check: runs the user's own check script before a push or a merge.
 * The request and verdict protocol follows zeroshot docs/concepts/delivery-validation.md (MIT).
 *
 * OMC_DELIVERY_CHECK_COMMAND holds an absolute path to a script outside the repository. It receives one JSON request
 * on stdin and prints one JSON verdict on stdout: {"verdict": "accepted" | "pending" | "repair" | "refused", "reason"}.
 * The script runs without a shell, with LANG=C only; it sets its own PATH and HOME. Every failure (a bad path, a
 * non-zero exit, a timeout, output that is not a verdict) is reported as "refused": the gate closes on error.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, sep } from 'node:path';

const SCHEMA = 'omc.delivery-check/v1';
const DEFAULT_TIMEOUT_S = 300;
// The hook runs inside run.cjs with a budget of 600 s (hooks.json). Before the check the hook makes six git calls of at most GIT_TIMEOUT_MS each, so the
// check gets at most 480 s: the sum stays under the budget, and run.cjs never times out first (its fail-open exit would let the push through).
export const MAX_TIMEOUT_S = 480;
export const GIT_TIMEOUT_MS = 10_000;
const REASON_MAX_CHARS = 400;
const VERDICTS = new Set(['accepted', 'pending', 'repair', 'refused']);

export function deliveryCheckTimeoutMs(env = process.env) {
  const raw = env.OMC_DELIVERY_CHECK_TIMEOUT_S;
  const seconds = raw === undefined || raw === '' ? NaN : Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_TIMEOUT_S * 1000;
  return Math.min(seconds, MAX_TIMEOUT_S) * 1000;
}

// Control characters are removed and the text is cut, so a check cannot write terminal sequences or long output into the log.
export function sanitizeReason(text) {
  const printable = [...String(text ?? '')].filter((ch) => {
    const code = ch.codePointAt(0);
    return code >= 0x20 && code !== 0x7f;
  });
  return printable.join('').slice(0, REASON_MAX_CHARS);
}

function refused(reason) {
  return { verdict: 'refused', reason: sanitizeReason(reason) };
}

// A git call that does not end within GIT_TIMEOUT_MS throws, and the check refuses.
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS }).trim();
}

function repositoryTop(cwd) {
  return realpathSync(git(['rev-parse', '--show-toplevel'], cwd));
}

// Returns null when the script may run, otherwise the reason it may not.
export function validateCheckPath(scriptPath, cwd) {
  if (!isAbsolute(scriptPath)) return 'the check command must be an absolute path';
  if (typeof process.getuid !== 'function') return 'the check command needs POSIX file permissions';
  let top;
  try {
    top = repositoryTop(cwd);
  } catch {
    return 'not inside a Git repository';
  }
  let stat;
  try {
    stat = lstatSync(scriptPath);
  } catch {
    return 'the check command does not exist';
  }
  if (stat.isSymbolicLink()) return 'the check command must not be a symbolic link';
  if (!stat.isFile()) return 'the check command must be a regular file';
  if (stat.uid !== process.getuid()) return 'the check command must be owned by the current user';
  if ((stat.mode & 0o022) !== 0) return 'the check command must not be writable by group or others';
  if ((stat.mode & 0o100) === 0) return 'the check command must be executable';
  const directory = realpathSync(dirname(scriptPath));
  if (directory === top || directory.startsWith(top + sep)) return 'the check command must live outside the repository';
  return null;
}

// The request the script receives. Stage is push, merge or review.
export function buildRequest({ stage, cwd, args }) {
  return {
    schema: SCHEMA,
    stage,
    cwd,
    head_revision: git(['rev-parse', 'HEAD'], cwd),
    tree: git(['rev-parse', 'HEAD^{tree}'], cwd),
    branch: git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd),
    dirty: git(['status', '--porcelain'], cwd) !== '',
    args,
  };
}

// Runs the configured check for one stage. Returns {verdict, reason}; verdict is one of accepted, pending, repair, refused.
export function runDeliveryCheck({ stage, cwd, args = [], env = process.env }) {
  const scriptPath = env.OMC_DELIVERY_CHECK_COMMAND;
  if (!scriptPath) return refused('OMC_DELIVERY_CHECK_COMMAND is not set');
  const problem = validateCheckPath(scriptPath, cwd);
  if (problem) return refused(problem);

  let request;
  let top;
  try {
    request = buildRequest({ stage, cwd, args });
    top = repositoryTop(cwd);
  } catch {
    return refused('could not read the Git state of the repository');
  }

  const result = spawnSync(scriptPath, [], {
    cwd: top,
    env: { LANG: 'C' },
    input: JSON.stringify(request),
    encoding: 'utf8',
    timeout: deliveryCheckTimeoutMs(env),
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024,
  });
  if (result.error) {
    return refused(result.error.code === 'ETIMEDOUT' ? 'the check timed out' : 'the check did not run');
  }
  if (result.status !== 0) return refused(`the check exited with code ${result.status}`);

  let verdict;
  try {
    verdict = JSON.parse(result.stdout);
  } catch {
    return refused('the check printed invalid JSON');
  }
  if (!verdict || typeof verdict !== 'object' || !VERDICTS.has(verdict.verdict)) {
    return refused('the check printed no valid verdict');
  }
  return { verdict: verdict.verdict, reason: sanitizeReason(verdict.reason) };
}
