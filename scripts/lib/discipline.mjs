/* global process */
// Discipline mode (OMC_DISCIPLINE=1, or ~/.omc/discipline.json written by `omc discipline on`). Off by default.
// The PostToolUse hook counts edits and passing checks per session in state/sessions/<id>/discipline.json. The Stop gate
// blocks a completion claim while the last edit has no passing check after it, at most MAX_BLOCKS_PER_EDIT times per edit.
// The gate names and the switch idea follow claude-octopus (MIT), .cursor-plugin/commands/octo-discipline.md; the text is written here.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';
import { claimsCompletion } from './completion-claim.mjs';
import { editFileTargets, isEditFileTool } from './edit-file-targets.mjs';
import { tokenizeBash, wordValue } from './shell-parse.mjs';

export const DISCIPLINE_STATE_NAME = 'discipline';
export const DISCIPLINE_STATE_FILE = 'discipline.json';
const DISCIPLINE_CONFIG_FILE = 'discipline.json';
const MAX_BLOCKS_PER_EDIT = 3;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// The shell tools whose check counts: Bash, and PowerShell on Windows, where Claude Code runs the commands in PowerShell.
const CHECK_TOOLS = new Set(['Bash', 'PowerShell']);
const VERIFY_TOOLS = new Set(['vitest', 'jest', 'tsc', 'eslint', 'ruff', 'mypy', 'pytest', 'phpunit', 'rspec']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
// Flags that make a runner print or list instead of checking: `eslint --version` verifies nothing.
const NO_CHECK_FLAGS = new Set(['--version', '--help', '-h', '--listTests', '--list', '--collect-only', '--watch']);
// A version flag given alone prints the version and checks nothing. The flags are per runner: `pytest -v` runs the suite.
const VERSION_FLAGS = new Map([
  ['eslint', ['-v', '-V']], ['tsc', ['-v', '-V']], ['jest', ['-v', '-V']], ['vitest', ['-v', '-V']],
  ['ruff', ['-V']], ['mypy', ['-V']], ['pytest', ['-V']], ['rspec', ['-v']],
]);
// A package manager runs a script by name: `npm run lint`, `pnpm lint`, `yarn test:unit`. Only these named checks count.
const CHECK_SCRIPT = /^(test(:[\w.-]+)?|lint|typecheck)$/;
// Edits of these files are not counted: docs and the state of the workflow are not what a check verifies.
const NON_CODE_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc']);

export const DISCIPLINE_DIRECTIVE = [
  '<discipline>',
  'Discipline mode is on. Apply these gates without being asked:',
  '1. Plan before code: for a non-trivial change, state the approach first (skills: plan, deep-interview).',
  '2. Verify before done: before you say "done", "fixed" or "passing", run the check and read its output (skill: verify).',
  '3. Review after a non-trivial change: check it against the spec and for quality, through a subagent (skill: review).',
  '4. Response to review: verify each review comment against the code before applying it.',
  '5. Investigation: for a bug, an error or a failing test, find the root cause before proposing a fix (skill: trace via skill-router).',
  '6. Knowledge work: for research, writing or design, lock the goal and the audience first (skill: remember via skill-router keeps the decisions).',
  '7. Decisions: compare options with criteria and scores, not prose.',
  'Off: `omc discipline off` or OMC_DISCIPLINE=0.',
  '</discipline>',
].join('\n');

const STOP_REASON = '[OMC DISCIPLINE] Files were edited after the last passing check. Run the test, lint or typecheck command '
  + 'and read its output before you say the work is done.';

function readJson(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

// The switch file is user configuration in ~/.omc, not workspace state.
function configPath(home) {
  const omcDir = join(home, '.omc');
  return join(omcDir, DISCIPLINE_CONFIG_FILE);
}

/** True when discipline mode is on: OMC_DISCIPLINE=1 or 0 decides; otherwise the config file's `enabled` does. */
export function disciplineOn(env = process.env, home = homedir()) {
  const value = String(env?.OMC_DISCIPLINE ?? '').trim();
  if (value === '1') return true;
  if (value === '0') return false;
  return existsSync(configPath(home)) && readJson(configPath(home)).enabled === true;
}

/** Writes the switch file `{enabled, since}` atomically. Returns its path. */
export function writeDisciplineConfig(enabled, home = homedir(), now = new Date()) {
  const file = configPath(home);
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify({ enabled, since: now.toISOString() }, null, 2)}\n`);
  return file;
}

// The tool a command runs and its arguments: `npx tsc -V`, `pnpm exec tsc -v` and `pnpm tsc -v` all run tsc.
function runnerOf(words) {
  const [first, second, third] = words;
  if (first === 'npx' || first === 'bunx') return { tool: second, args: words.slice(2) };
  if (PACKAGE_MANAGERS.has(first) && second === 'exec') return { tool: third, args: words.slice(3) };
  if (first !== 'npm' && PACKAGE_MANAGERS.has(first) && VERIFY_TOOLS.has(second)) return { tool: second, args: words.slice(2) };
  return { tool: first, args: words.slice(1) };
}

// Leading `cd <dir> &&` and `timeout <seconds>` pass the check's exit code through, so they do not stop it from counting.
const TIMEOUT_SECONDS = /^\d+(\.\d+)?[smhd]?$/;
function skipPassThroughPrefix(tokens, command) {
  const text = (token) => String(wordValue(token, command) ?? '');
  let rest = tokens;
  for (;;) {
    const [head, arg, next] = rest;
    if (head?.type === 'word' && text(head) === 'cd' && arg?.type === 'word' && next?.type === 'op' && next.value === '&&') {
      rest = rest.slice(3);
    } else if (head?.type === 'word' && text(head) === 'timeout' && arg?.type === 'word' && TIMEOUT_SECONDS.test(text(arg))) {
      rest = rest.slice(2);
    } else {
      return rest;
    }
  }
}

// The words of one command without its leading environment assignments. Null when the text does not parse, or when a shell operator
// follows its pass-through prefix: then the exit code of the command is not the check's.
function singleCommandWords(command) {
  if (typeof command !== 'string' || command.trim() === '') return null;
  const { tokens: parsed, errors } = tokenizeBash(command);
  if (errors.length > 0) return null;
  const tokens = skipPassThroughPrefix(parsed, command);
  if (tokens.some((token) => token.type === 'op')) return null;
  const words = tokens.filter((token) => token.type === 'word').map((token) => String(wordValue(token, command) ?? ''));
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  return words;
}

/** True for a single verification command: a test, lint or typecheck runner, with no shell operator after the prefix (its exit code is the check's). */
export function isVerifyCommand(command) {
  const words = singleCommandWords(command);
  if (words === null || words.length === 0) return false;
  if (words.some((word) => NO_CHECK_FLAGS.has(word))) return false;
  const [first, second, third] = words;
  const { tool, args } = runnerOf(words);
  if (args.length === 1 && VERSION_FLAGS.get(tool)?.includes(args[0])) return false;
  if ((first === 'npx' || first === 'bunx') && VERIFY_TOOLS.has(second)) return true;
  if (VERIFY_TOOLS.has(first)) return true;
  if (PACKAGE_MANAGERS.has(first)) {
    if (second === 'run' || second === 'run-script') return CHECK_SCRIPT.test(third ?? '');
    if (second === 'exec') return VERIFY_TOOLS.has(third);
    // pnpm, yarn and bun also run a tool by name: `pnpm vitest run`, `yarn eslint .`.
    if (first !== 'npm' && VERIFY_TOOLS.has(second)) return true;
    // npm has one shortcut, `npm test`; pnpm, yarn and bun also run a script named by their first argument.
    return first === 'npm' ? second === 'test' : CHECK_SCRIPT.test(second ?? '');
  }
  if ((first === 'go' || first === 'cargo' || first === 'make') && second === 'test') return true;
  if (first === 'node' && second === '--test') return true;
  return (first === 'python' || first === 'python3') && second === '-m' && third === 'pytest';
}

// The omc commands that run a check and judge its result themselves. `omc ralph verify --write-baseline` only records the current
// failures, so it is not one of them.
function omcCheckOf(words) {
  const [first, second, third] = words;
  if (first !== 'omc') return null;
  if (second === 'check') return 'check';
  if (second === 'finalize' && third === 'run') return 'finalize';
  if (second === 'ralph' && third === 'verify' && !words.includes('--write-baseline')) return 'ralph';
  return null;
}

const CHECK_PASSED_LINE = 'omc check: passed.';
// A passing `omc finalize run` prints one line per command: `<name>: passed`, or `<name>: passed in CI run ...` for a CI job.
const finalizePassedLine = (line) => line.endsWith(': passed') || line.includes(': passed in CI run ');
const finalizeNotPassedLine = (line) => line.includes(': failed') || line.endsWith(': timeout');
const ralphAllPassedLine = (line) => line.startsWith('ralph verify: all ') && line.endsWith(' gate command(s) exited 0');

/**
 * The report of `omc check --json`: the JSON object that ends the output. Text before it (stderr, which the hook joins ahead of
 * stdout) is skipped. JSON.stringify starts the top-level object on its own line and never puts a raw line break inside a string,
 * so the last line that starts with `{` opens the report. Text after the report makes it fail to parse.
 */
function checkJsonReport(lines) {
  let start = lines.length - 1;
  while (start >= 0 && !lines[start].startsWith('{')) start -= 1;
  if (start < 0) return null;
  try {
    return JSON.parse(lines.slice(start).join('\n'));
  } catch {
    return null;
  }
}

/**
 * True when `command` is one of the omc checks and `output` is the output of a run that passed. `omc check` ends its text report
 * with `omc check: passed.`; `omc check --json` prints a report with status passed and exitCode 0. `omc finalize run` prints a passed
 * line per command and no failure line. `omc ralph verify` prints its all-passed line. A help text, a run that checked nothing and
 * an error print none of these.
 */
export function omcCheckPassed(command, output) {
  const words = singleCommandWords(command);
  if (words === null || words.some((word) => NO_CHECK_FLAGS.has(word))) return false;
  const kind = omcCheckOf(words);
  if (kind === null || typeof output !== 'string') return false;
  const lines = output.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line !== '');
  if (kind === 'ralph') return lines.some(ralphAllPassedLine);
  if (kind === 'finalize') {
    if (lines.some((line) => line.startsWith('omc finalize run:') || finalizeNotPassedLine(line))) return false;
    return lines.some(finalizePassedLine);
  }
  if (words.includes('--json')) {
    const report = checkJsonReport(lines);
    return report?.status === 'passed' && report.exitCode === 0;
  }
  return lines.length > 0 && lines[lines.length - 1].startsWith(CHECK_PASSED_LINE);
}

/** The fresh-test mode from OMC_FRESH_TEST: `on` (one reminder per stale completion), `shadow` (log only) or `off` (default). */
export function freshTestMode(env = process.env) {
  const value = String(env?.OMC_FRESH_TEST ?? '').trim();
  if (value === '1') return 'on';
  if (value === 'shadow') return 'shadow';
  return 'off';
}

function readState(path) {
  return existsSync(path) ? readJson(path) : {};
}

/**
 * Applies `change(state)` to the state file under its lock and writes the result atomically. Returns true only when the write
 * landed. withStateFileLockSync reports a lock it did not acquire by returning `{ acquired: false }`, not by throwing, so that
 * result is checked here, and any error of the write is a failure too.
 */
function update(path, change) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const result = withStateFileLockSync(path, () => {
      const state = readState(path);
      atomicWriteFileSync(path, `${JSON.stringify(change(state), null, 2)}\n`);
    });
    return result.acquired === true;
  } catch {
    return false;
  }
}

// A team worker's worktree is `<repo>/.omc/team/<team>/worktrees/<worker>`: the files under its root are code, not tool state.
// The greedy prefix stops at the innermost worktree root.
const TEAM_WORKTREE_ROOT = /^(?:.*\/)?\.omc\/team\/[^/]+\/worktrees\/[^/]+\//;

/** True for an edit of code: not a Markdown or text file, and not a file under `.omc` outside a team worktree. */
function isCodeEdit(filePath) {
  if (typeof filePath !== 'string' || filePath === '') return true;
  const normalized = filePath.replace(/\\/g, '/').replace(TEAM_WORKTREE_ROOT, '');
  if (normalized.split('/').includes('.omc')) return false;
  return !NON_CODE_EXTENSIONS.has(extname(normalized).toLowerCase());
}

/**
 * True for an edit call that writes code. An edit_file call writes the paths its input text names: it is code when one of them
 * is. When the input text is not known, or names no path, the call counts, as a write without a path does.
 */
function isCodeEditCall(toolName, filePath, input) {
  if (!isEditFileTool(toolName)) return isCodeEdit(filePath);
  if (typeof input !== 'string') return true;
  const targets = editFileTargets(input);
  return targets.length === 0 || targets.some((target) => isCodeEdit(target));
}

// Counts one event: the sequence number of the state grows, and `field` takes its value. Sequence numbers only grow.
function countEvent(path, field) {
  update(path, (state) => {
    const seq = (Number.isInteger(state.seq) ? state.seq : 0) + 1;
    return { ...state, seq, [field]: seq };
  });
}

/** Counts a passing check that a hook ran itself, such as the test run of auto-check on Stop. It counts as a passing Bash check does. */
export function recordDisciplinePass(path) {
  countEvent(path, 'lastVerifySeq');
}

/**
 * Counts one successful edit of code (`lastEditSeq`) or one passing check (`lastVerifySeq`). `input` is the input text of an
 * edit_file call. `output` is the output of a shell call: it tells whether an omc check passed (see omcCheckPassed).
 */
export function recordDisciplineEvent(path, { toolName, command, filePath, input, output, failed = false, background = false }) {
  if (failed) return;
  const isEdit = EDIT_TOOLS.has(toolName) || isEditFileTool(toolName);
  // A check started with run_in_background is still running when PostToolUse arrives: it has not passed yet.
  const passingCheck = CHECK_TOOLS.has(toolName) && !background && (isVerifyCommand(command) || omcCheckPassed(command, output));
  if (isEdit ? !isCodeEditCall(toolName, filePath, input) : !passingCheck) return;
  countEvent(path, isEdit ? 'lastEditSeq' : 'lastVerifySeq');
}

/**
 * The Stop gate: a block when the last edit has no passing check after it and the message claims completion. After
 * MAX_BLOCKS_PER_EDIT blocks for one edit it releases the stop. Returns null when there is nothing to say. The block
 * does not spend its counter by itself: the caller calls `count()` when the block goes out as a block. `count()` returns true
 * only when the counter was written; a block whose counter is not written must not go out. A caller that releases the Stop
 * instead (a soft exit) does not call it, so the release spends nothing.
 */
export function disciplineStopBlock(path, message) {
  const state = readState(path);
  const edit = state.lastEditSeq;
  if (!Number.isInteger(edit)) return null;
  if (Number.isInteger(state.lastVerifySeq) && state.lastVerifySeq > edit) return null;
  if (!claimsCompletion(message)) return null;
  const blocks = state.blockedSeq === edit && Number.isInteger(state.blocks) ? state.blocks : 0;
  if (blocks >= MAX_BLOCKS_PER_EDIT) return null;
  return {
    decision: 'block',
    reason: STOP_REASON,
    discipline: true,
    count: () => update(path, (current) => {
      const spent = current.blockedSeq === edit && Number.isInteger(current.blocks) ? current.blocks : 0;
      return { ...current, blockedSeq: edit, blocks: spent + 1 };
    }),
  };
}
