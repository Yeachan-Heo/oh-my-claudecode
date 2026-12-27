// Receipts of the finalize gate: one JSON file per finalize command under <omcRoot>/finalize/<repository>/receipts/.
// A receipt is valid only for the commit it was produced on and only while the working tree outside the state
// directory is clean. Each repository has its own directory, so repositories that share one state root do not
// overwrite each other's receipts. Git calls are bounded (3 s); commands run in their own process group under a time limit.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';

const GIT_TIMEOUT_MS = 3000;
const DEFAULT_TIMEOUT_SEC = 600;
// A review written by an automatic source never replaces a review of the same HEAD that does not approve.
const AUTOMATIC_REVIEW_SOURCES = new Set(['advisor', 'ultragoal-checkpoint']);
// Git variables that point git at another repository or index. A hook runs inside a repository, and a finalize check must
// see the repository at its own path, so these are removed from the environment of every git call and every command.
const REPOSITORY_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];
// A finalize command name is also the receipt file name, so it must be a plain identifier.
const COMMAND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// The receipt file name is the command name plus '.json', which stays far below the name limit of common file systems.
const COMMAND_NAME_MAX = 64;
// The keys of one command entry. Another key is refused: a misspelt one (timeoutsec) would otherwise be ignored without a word.
const COMMAND_KEYS = ['name', 'run', 'lane', 'timeoutSec'];
// setTimeout takes at most 2147483647 milliseconds; a larger time limit would fire at once, so it is refused.
const MAX_TIMEOUT_SEC = 2147483;
// The validation lanes of src/ultragoal/validation-policy.ts (VALIDATION_LANES, a test checks they are equal); a command names one in `lane`.
export const FINALIZE_LANES = ['unit', 'types-lint', 'qa', 'code-review', 'architect-review'];
// A signal that ends a finalize run: the command's process group is killed first, and the run rejects with no receipt.
const RUN_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** The digest of a command's run text. A receipt names the text it ran, so an edited command does not keep an earlier pass. */
export function commandRunHash(run) {
  return createHash('sha256').update(run).digest('hex');
}

/** The environment of a child process of the finalize gate: the process environment without the repository variables. */
export function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const name of REPOSITORY_ENV) delete env[name];
  return env;
}

function git(cwd, args) {
  try {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: childEnv({ LC_ALL: 'C' }),
    });
  } catch {
    return null;
  }
}

/** The top-level directory of the repository that contains cwd, or null outside a repository. */
export function gitTop(cwd) {
  return git(cwd, ['rev-parse', '--show-toplevel'])?.trim() || null;
}

/** The commit of HEAD, or null without a commit or outside a repository. */
export function gitHead(cwd) {
  return git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])?.trim() || null;
}

/** The branch name of HEAD, or null when HEAD is detached. */
export function gitBranch(cwd) {
  return git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'])?.trim() || null;
}

/**
 * True when base..head holds at least one commit and those commits change at least one path. A base that is not a commit, is the head commit itself,
 * or is not a plain ref name gives false: a review of such a range reviews no committed change.
 */
export function hasCommittedChange(cwd, base, head) {
  if (typeof base !== 'string' || base === '' || base.startsWith('-')) return false;
  const baseCommit = git(cwd, ['rev-parse', '--verify', '-q', `${base}^{commit}`])?.trim();
  if (!baseCommit || baseCommit === head) return false;
  const commits = git(cwd, ['rev-list', '--count', `${baseCommit}..${head}`])?.trim();
  if (!commits || commits === '0') return false;
  const changed = git(cwd, ['diff', '--name-only', baseCommit, head]);
  return changed !== null && changed.trim() !== '';
}

/**
 * A path relative to the repository top-level, as a git pathspec. git reads forward slashes on every platform, while
 * path.relative returns backslashes on Windows; a backslash is never a separator in a pathspec.
 */
export function pathspecOf(relativePath) {
  return relativePath.replace(/\\/g, '/');
}

function treeClean(top, omcRoot) {
  const rel = relative(top, omcRoot);
  const exclude = rel && !rel.startsWith('..') && !isAbsolute(rel) ? [`:(exclude)${pathspecOf(rel)}`] : [];
  const status = git(top, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', '.', ...exclude]);
  return status !== null && status.trim() === '';
}

/**
 * The finalize state of the repository at cwd, read with three git calls: the directory of its receipts and reviews,
 * the commit of HEAD (null without a commit), and whether nothing is changed or untracked outside the state directory.
 * Outside a repository the state has no commit and is never clean.
 */
export function repoState(cwd, omcRoot) {
  const top = gitTop(cwd);
  if (!top) return { dir: finalizeDirFor(omcRoot, resolve(cwd)), head: null, clean: false };
  const head = git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])?.trim() || null;
  return { dir: finalizeDirFor(omcRoot, top), head, clean: treeClean(top, omcRoot) };
}

function finalizeDirFor(omcRoot, top) {
  const key = createHash('sha256').update(top).digest('hex').slice(0, 16);
  return join(omcRoot, 'finalize', key);
}

export function readReceipt(dir, name) {
  const file = join(dir, 'receipts', `${name}.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeReceipt(dir, receipt) {
  mkdirSync(join(dir, 'receipts'), { recursive: true });
  writeFileSync(join(dir, 'receipts', `${receipt.name}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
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
export function readPrReceipt(dir) {
  return readJsonFile(join(dir, 'pr.json'));
}

export function writePrReceipt(dir, receipt) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pr.json'), `${JSON.stringify(receipt, null, 2)}\n`);
}

/** Removes the pull request receipt: a PR seen open at HEAD is no longer a receipt once the network check stops seeing it. */
export function clearPrReceipt(dir) {
  rmSync(join(dir, 'pr.json'), { force: true });
}

/** The latest review verdict for a commit: { head, verdict, evidence, source, kind, at }. */
export function readReview(dir) {
  return readJsonFile(join(dir, 'review.json'));
}

/**
 * Records a review verdict for HEAD and returns the review that is stored afterwards. APPROVE is an approval; any other
 * verdict is kept as a review-failure so that a later check reports it instead of finding no review at all. An automatic
 * source (the advisor, the ultragoal checkpoint) does not replace a review of the same HEAD that does not approve: the
 * stored review is returned unchanged.
 */
export function recordReview(dir, { head, verdict, evidence, source }) {
  const existing = readReview(dir);
  if (AUTOMATIC_REVIEW_SOURCES.has(source) && existing?.head === head && existing.verdict !== 'APPROVE') return existing;
  mkdirSync(dir, { recursive: true });
  const receipt = {
    head,
    verdict,
    evidence,
    source,
    kind: verdict === 'APPROVE' ? 'approval' : 'review-failure',
    at: new Date().toISOString(),
  };
  writeFileSync(join(dir, 'review.json'), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

// The problem with one entry of a finalize command list, or null when the entry can run.
function entryProblem(command, index) {
  const label = `finalize command ${index + 1}`;
  if (command === null || typeof command !== 'object' || Array.isArray(command)) return `${label} is not an object`;
  if (typeof command.name !== 'string' || !COMMAND_NAME_RE.test(command.name)) {
    return `${label} has a name that is not a plain identifier (letters, digits, dot, underscore, dash; starting with a letter or digit)`;
  }
  if (command.name.length > COMMAND_NAME_MAX) return `finalize command ${command.name} has a name longer than ${COMMAND_NAME_MAX} characters`;
  if (typeof command.run !== 'string' || command.run.trim() === '') return `finalize command ${command.name} needs a non-empty run`;
  if (command.lane != null && typeof command.lane !== 'string') return `finalize command ${command.name} has a lane that is not a string`;
  if (command.lane != null && !FINALIZE_LANES.includes(command.lane)) {
    return `finalize command ${command.name} has a lane that is not one of ${FINALIZE_LANES.join(', ')}`;
  }
  if (command.timeoutSec != null && !(typeof command.timeoutSec === 'number' && command.timeoutSec > 0 && command.timeoutSec <= MAX_TIMEOUT_SEC)) {
    return `finalize command ${command.name} has a timeoutSec that is not a positive number of at most ${MAX_TIMEOUT_SEC} seconds`;
  }
  const unknown = Object.keys(command).find((key) => !COMMAND_KEYS.includes(key));
  if (unknown !== undefined) return `finalize command ${command.name} has an unknown key ${JSON.stringify(unknown)}; its keys are ${COMMAND_KEYS.join(', ')}`;
  return null;
}

/**
 * The problems of a finalize command list, as { name, reason }; empty when every entry can run. Every reader and runner of the
 * list checks it first: a name is the receipt file name, so it must be a plain identifier, and it is listed once.
 */
export function commandProblems(commands) {
  const problems = [];
  const names = new Set();
  commands.forEach((command, index) => {
    const reason = entryProblem(command, index);
    if (reason) {
      problems.push({ name: command?.name ?? null, reason });
      return;
    }
    if (names.has(command.name)) problems.push({ name: command.name, reason: `finalize command ${command.name} is listed twice` });
    names.add(command.name);
  });
  return problems;
}

/**
 * Records a receipt for a finalize command that a verified CI run passed on this commit. No command runs here; the
 * receipt names the CI run in `runId`.
 */
export function recordCiReceipt(dir, { name, lane, run, head, runId }) {
  const receipt = { name, lane: lane ?? null, head, runSha256: commandRunHash(run), exitCode: 0, timedOut: false, at: new Date().toISOString(), source: 'ci-evidence', runId };
  writeReceipt(dir, receipt);
  return receipt;
}

/**
 * A receipt is valid when its command, with the same run text, passed on the commit of `state` (see repoState) and the working
 * tree is clean. `state` is read once per evaluation, so the checks of several commands share the same git calls.
 */
export function isReceiptValid(receipt, state, command) {
  if (!receipt || receipt.changed || receipt.timedOut || receipt.exitCode !== 0) return false;
  if (receipt.runSha256 !== commandRunHash(command.run)) return false;
  return state.head !== null && receipt.head === state.head && state.clean;
}

// Kills the command's process tree: on Windows taskkill /T ends the children with the shell, on POSIX the group leads it.
function killGroup(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The group already exited.
  }
}

/**
 * Runs one finalize command with `bash -lc` in its own process group (on Windows, the shell alone). On the time limit the
 * group is killed and the receipt records `timedOut`. A command that moved HEAD or made the clean working tree dirty records
 * `changed` ('head' or 'tree'): its receipt is never valid, because it names a commit the command did not leave behind.
 * The receipt is written in both cases and returned. A signal (SIGINT, SIGTERM, SIGHUP) kills the group and rejects: no receipt is written.
 */
export function runCheck(command, { cwd, omcRoot }) {
  const problem = entryProblem(command, 0);
  if (problem) return Promise.reject(new Error(problem));
  const state = repoState(cwd, omcRoot);
  const timeoutMs = Math.round((command.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000);
  return new Promise((done, reject) => {
    let timedOut = false;
    let settled = false;
    let interrupted = null;
    const fail = (error) => reject(new Error(`could not write the receipt of ${command.name}: ${error instanceof Error ? error.message : String(error)}`));
    // The receipt of an earlier run is removed before the command starts, so that a run whose receipt cannot be written
    // leaves no earlier pass behind. A failure here stops the run before the command is spawned.
    try {
      rmSync(join(state.dir, 'receipts', `${command.name}.json`), { force: true });
    } catch (error) {
      fail(error);
      return;
    }
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      release();
      if (interrupted) {
        reject(new Error(`${command.name} was interrupted by ${interrupted}: its process group was killed and no receipt was written`));
        return;
      }
      const after = repoState(cwd, omcRoot);
      const changed = after.head !== state.head ? 'head' : state.clean && !after.clean ? 'tree' : null;
      const receipt = {
        name: command.name,
        lane: command.lane ?? null,
        head: state.head,
        exitCode,
        timedOut,
        changed,
        runSha256: commandRunHash(command.run),
        at: new Date().toISOString(),
      };
      try {
        writeReceipt(state.dir, receipt);
      } catch (error) {
        fail(error);
        return;
      }
      done(receipt);
    };
    const child = spawn('bash', ['-lc', command.run], {
      cwd,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: 'ignore',
      env: childEnv(),
    });
    // A signal ends the run: the group of the command is killed, and the run rejects (see finish).
    const onSignal = new Map(RUN_SIGNALS.map((signal) => [signal, () => {
      interrupted = signal;
      killGroup(child);
    }]));
    for (const [signal, handler] of onSignal) process.on(signal, handler);
    const release = () => {
      for (const [signal, handler] of onSignal) process.off(signal, handler);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeoutMs);
    child.on('error', () => finish(null));
    child.on('exit', (code) => finish(timedOut ? null : code));
  });
}
