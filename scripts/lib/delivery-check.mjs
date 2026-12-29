/**
 * Delivery check: runs the user's own check script before a push or a merge.
 * The request and verdict protocol follows zeroshot docs/concepts/delivery-validation.md (MIT).
 *
 * OMC_DELIVERY_CHECK_COMMAND holds an absolute path to a script outside the repository. It receives one JSON request
 * on stdin and prints one JSON verdict on stdout: {"verdict": "accepted" | "pending" | "repair" | "refused", "reason"}.
 * The script runs without a shell, with a clean environment: only LANG=C, and SYSTEMROOT on Windows. OMC sets neither PATH nor HOME for it;
 * what the OS adds at process start is not restricted here. On Windows the script is a .mjs, .cjs
 * or .js file that Node runs (a Windows file has no shebang), and the POSIX owner and mode checks do not apply there.
 * Every failure (a bad path, a non-zero exit, a timeout, output that is not a verdict) is reported as "refused": the
 * gate closes on error.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

const SCHEMA = 'omc.delivery-check/v1';
const DEFAULT_TIMEOUT_S = 300;
// The hook runs inside run.cjs with a budget of 600 s (hooks.json). One hook call shares one budget of MAX_TIMEOUT_S for all its checks: each check
// takes the time the budget has left, and a check makes at most six git calls of GIT_TIMEOUT_MS each. The git calls and the checks of one call
// stay under the 600 s, so run.cjs never times out first (its fail-open exit would let the push through).
export const MAX_TIMEOUT_S = 480;
export const GIT_TIMEOUT_MS = 10_000;
// A check is not started with less than this left of the budget: it would be cut off before it could answer, so it is refused instead.
export const MIN_CHECK_MS = 30_000;
const REASON_MAX_CHARS = 400;
const VERDICTS = new Set(['accepted', 'pending', 'repair', 'refused']);

export function deliveryCheckTimeoutMs(env = process.env) {
  const raw = env.OMC_DELIVERY_CHECK_TIMEOUT_S;
  const seconds = raw === undefined || raw === '' ? NaN : Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_TIMEOUT_S * 1000;
  // spawnSync accepts only a whole number of milliseconds, and 16.1 * 1000 is 16100.000000000002. At least 1 ms: spawnSync reads 0 as no timeout.
  return Math.max(1, Math.round(Math.min(seconds, MAX_TIMEOUT_S) * 1000));
}

// The time one check may run: its configured timeout, cut to the time the hook's budget has left. Null when less than MIN_CHECK_MS is left.
export function checkTimeoutMs(env, deadlineMs, now = Date.now()) {
  const left = deadlineMs - now;
  if (left < MIN_CHECK_MS) return null;
  return Math.floor(Math.min(deliveryCheckTimeoutMs(env), left));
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
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS }).trim();
}

function repositoryTop(cwd) {
  // realpathSync.native resolves 8.3 short names on Windows, which the JS realpathSync does not; resolve turns git's C:/ into C:\.
  return realpathSync.native(resolve(git(['rev-parse', '--show-toplevel'], cwd)));
}

const WINDOWS_SCRIPT = /\.(mjs|cjs|js)$/i;

// Returns null when the script may run, otherwise the reason it may not. On Windows the owner and mode checks are skipped (POSIX
// uid and mode bits have no meaning there); the file must be a regular file that Node runs, and outside the repository.
export function validateCheckPath(scriptPath, cwd) {
  if (!isAbsolute(scriptPath)) return 'the check command must be an absolute path';
  const windows = process.platform === 'win32';
  if (windows && !WINDOWS_SCRIPT.test(scriptPath)) return 'on Windows the check command must be a .mjs, .cjs or .js script';
  if (!windows && typeof process.getuid !== 'function') return 'the check command needs POSIX file permissions';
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
  if (!windows) {
    if (stat.uid !== process.getuid()) return 'the check command must be owned by the current user';
    if ((stat.mode & 0o022) !== 0) return 'the check command must not be writable by group or others';
    if ((stat.mode & 0o100) === 0) return 'the check command must be executable';
  }
  const directory = realpathSync.native(dirname(scriptPath));
  if (insideDirectory(directory, top, windows)) return 'the check command must live outside the repository';
  return null;
}

// Windows paths are compared without case (C:\Repo and c:\repo are one directory there).
function insideDirectory(directory, top, windows) {
  const dir = windows ? directory.toLowerCase() : directory;
  const root = windows ? top.toLowerCase() : top;
  return dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);
}

// The program and arguments that run the check: on Windows Node runs the script; elsewhere the script runs by itself (shebang).
function checkLaunch(scriptPath) {
  return process.platform === 'win32' ? { file: process.execPath, args: [scriptPath] } : { file: scriptPath, args: [] };
}

// The environment of the check: LANG=C, and SYSTEMROOT on Windows, without which Node does not start there.
function checkEnv() {
  const env = { LANG: 'C' };
  if (process.platform === 'win32' && process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
  return env;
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
    dirty: git(['--no-optional-locks', 'status', '--porcelain'], cwd) !== '',
    args,
  };
}

// Runs the configured check for one stage. Returns {verdict, reason}; verdict is one of accepted, pending, repair, refused. deadlineMs is the end of
// the budget the caller shares with its other checks (default: a budget of its own).
export function runDeliveryCheck({ stage, cwd, args = [], env = process.env, deadlineMs = Date.now() + MAX_TIMEOUT_S * 1000 }) {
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
  // The git calls above count against the budget, so the check gets what is left after them.
  const timeoutMs = checkTimeoutMs(env, deadlineMs);
  if (timeoutMs === null) return refused('the hook budget has no time left for the check');

  let result;
  try {
    const launch = checkLaunch(scriptPath);
    result = spawnSync(launch.file, launch.args, {
      cwd: top,
      env: checkEnv(),
      input: JSON.stringify(request),
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
    });
  } catch {
    return refused('the check did not run');
  }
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
