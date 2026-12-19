/* global process */
// TDD guard (OMC_TDD_GUARD). The PreToolUse hook refuses a write to a source file until the session shows the test step that
// comes first: in the order modes a test edit newer than the last green test run; in the strict modes a red test run newer
// than the last test edit and the last green run. The PostToolUse hooks record the events that the rules read.
//
// Modes: `1` (order, armed by the tdd skill), `strict` (strict, armed by the tdd skill), `always` (order, no arming),
// `always-strict` (strict, no arming). Any other value, or no value, leaves the guard off.
// Arming: the session invoked the tdd skill (Skill call). The skill state file does not carry the tdd skill (the protection map
// of pre-tool-enforcer.mjs lists the skills that persist their state), so the guard keeps its own stamp `skillAt`.
//
// State: one file per session, tdd-guard.json under the state root (resolveSessionStatePathsForHook). Every write takes the
// state lock and is atomic. Each stamp is a millisecond time that is strictly greater than every stamp already in the file,
// so two events in the same millisecond keep their order. The decision reads the file only. Every failure lets the call through.
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';
import { tokenizeBash, wordValue } from './shell-parse.mjs';

export const TDD_STATE_NAME = 'tdd-guard';
export const TDD_STATE_FILE = 'tdd-guard.json';
export const TDD_FIELDS = ['skillAt', 'lastTestEditAt', 'lastRedAt', 'lastGreenAt'];

const MODES = new Map([
  ['1', { strict: false, needsSkill: true }],
  ['strict', { strict: true, needsSkill: true }],
  ['always', { strict: false, needsSkill: false }],
  ['always-strict', { strict: true, needsSkill: false }],
]);

// The tools that write a file. The PreToolUse guard refuses them and the PostToolUse recorder sets the state for them, so both read this set.
export const TDD_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const WRITE_PATH_FIELDS = ['file_path', 'filePath', 'notebook_path', 'path', 'file'];
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'e2e', '__mocks__', 'fixtures']);
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.rb', '.php', '.cs', '.c', '.cc', '.cpp', '.h', '.hpp', '.swift', '.scala']);

export const ORDER_REFUSAL = '[TDD GUARD] write the failing test first: no test file was edited since the last green test run. '
  + 'Edit the test for this change, run it and watch it fail, then change the source.';
export const ORDER_REFUSAL_FIRST = '[TDD GUARD] write the failing test first: no test file was edited yet. '
  + 'Edit the test for this change, run it and watch it fail, then change the source.';
export const STRICT_REFUSAL = '[TDD GUARD] run the test and watch it fail first: the last red run is older than the last test edit or the last green run. '
  + 'Run the test command directly, without a pipe (|), || or ;, so that its failure is recorded. '
  + 'Accepted forms: npm test, npm run test, pnpm run test, yarn test, bun test, npx vitest, pnpm exec vitest, vitest, jest, '
  + 'pytest, uv run pytest, go test, cargo test, make test, mvn test, ./gradlew test, dotnet test, deno test, node --test.';

/** The mode of the switch OMC_TDD_GUARD, or null when the guard is off. Only the trimmed value counts. */
export function tddGuardMode(env = process.env) {
  const mode = MODES.get(String(env?.OMC_TDD_GUARD ?? '').trim());
  return mode ? { ...mode } : null;
}

/** True when the model check (OMC_TDD_GUARD_MODEL=1, lib/tdd-model-guard.mjs) is on. Only the trimmed value 1 counts. */
export function tddModelOn(env = process.env) {
  return String(env?.OMC_TDD_GUARD_MODEL ?? '').trim() === '1';
}

/** True when the guard records its state: a rule mode or the model check is on. */
export function tddStateOn(env = process.env) {
  return tddGuardMode(env) !== null || tddModelOn(env);
}

/** True for the skill name tdd, with or without the plugin prefix. */
export function isTddSkill(skillName) {
  return String(skillName ?? '').trim().toLowerCase().replace(/^oh-my-claudecode:/, '') === 'tdd';
}

/** Path of a write relative to the project directory `cwd`, '/' separated; null when there is no path or it lies outside `cwd`. */
export function relativeWritePath(data, cwd) {
  for (const input of [data?.tool_input, data?.toolInput]) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) continue;
    for (const field of WRITE_PATH_FIELDS) {
      const value = input[field];
      if (typeof value !== 'string' || value.trim() === '') continue;
      const rel = relative(cwd, resolve(cwd, value));
      if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
      return rel.split(sep).join('/');
    }
  }
  return null;
}

/** A test file by its name or by a test directory on the path (relative path, '/' separated). */
export function isTestPath(rel) {
  const parts = rel.split('/');
  const name = parts[parts.length - 1];
  if (parts.slice(0, -1).some((part) => TEST_DIRS.has(part))) return true;
  return name.includes('.test.') || name.includes('.spec.') || name.endsWith('_test.go') || /^test_.*\.py$/.test(name) || name.endsWith('_test.py');
}

/** A source file that the order rule guards: a listed source extension, not a test, not a config file, not a declaration file, not under .omc/. */
export function isGuardedSource(rel) {
  const parts = rel.split('/');
  const name = parts[parts.length - 1];
  if (parts.includes('.omc')) return false;
  if (!SOURCE_EXTENSIONS.has(extname(name))) return false;
  if (name.includes('.config.') || name.endsWith('.d.ts')) return false;
  return !isTestPath(rel);
}

const isStamp = (value) => typeof value === 'number' && Number.isFinite(value);

/** The refusal text of a write under the mode, or null when the write may go on. `state` is the parsed tdd-guard.json. */
export function tddWriteRefusal(mode, state) {
  if (mode.needsSkill && !isStamp(state.skillAt)) return null;
  const edit = state.lastTestEditAt;
  const red = state.lastRedAt;
  const green = state.lastGreenAt;
  if (mode.strict) {
    const redIsCurrent = isStamp(red) && (!isStamp(edit) || red > edit) && (!isStamp(green) || red > green);
    return redIsCurrent ? null : STRICT_REFUSAL;
  }
  const editIsCurrent = isStamp(edit) && (!isStamp(green) || edit > green);
  if (editIsCurrent) return null;
  // Refused with no test edit on record: the text says so when there was no green run either.
  return isStamp(green) ? ORDER_REFUSAL : ORDER_REFUSAL_FIRST;
}

/** The state fields that a successful write (TDD_WRITE_TOOLS) sets: `lastTestEditAt` when the path is a test file. */
export function tddFieldsOfWrite(data, cwd) {
  const rel = relativeWritePath(data, cwd);
  return rel !== null && isTestPath(rel) ? ['lastTestEditAt'] : [];
}

const TEST_RUNNERS = new Set(['vitest', 'jest', 'pytest', 'phpunit', 'rspec']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
// Tool and subcommand pairs whose subcommand is the test run (go test, make test, ./gradlew test ...).
const TEST_SUBCOMMANDS = new Map([
  ['go', 'test'], ['cargo', 'test'], ['dotnet', 'test'], ['deno', 'test'], ['mvn', 'test'],
  ['make', 'test'], ['gradle', 'test'], ['./gradlew', 'test'],
]);

/**
 * True for a single test command: the runners of the test list (npm test, npm run test, pnpm exec vitest, npx vitest, go test,
 * cargo test, bun test, uv run pytest, make test, pytest ...). A leading `cd <dir> &&` is allowed, since the exit code is then the
 * test's. Any other shell operator (a pipe, ||, ;, &, a subshell, a further &&) makes it not one: its exit code is not the test's.
 */
export function isTestCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') return false;
  const { tokens, errors } = tokenizeBash(command);
  if (errors.length > 0) return false;
  const cdPrefix = tokens.length >= 3
    && tokens[0].type === 'word' && wordValue(tokens[0], command) === 'cd'
    && tokens[1].type === 'word'
    && tokens[2].type === 'op' && tokens[2].value === '&&';
  const body = cdPrefix ? tokens.slice(3) : tokens;
  if (body.some((token) => token.type === 'op')) return false;
  const words = body.filter((token) => token.type === 'word').map((token) => String(wordValue(token, command) ?? ''));
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  const [first, second, third] = words;
  if (first === undefined) return false;
  if (TEST_RUNNERS.has(first)) return true;
  if ((first === 'npx' || first === 'bunx') && TEST_RUNNERS.has(second)) return true;
  if (PACKAGE_MANAGERS.has(first)) {
    if (second === 'test') return true;
    if (second === 'run' && /^test(:|$)/.test(third ?? '')) return true;
    if (second === 'exec' && TEST_RUNNERS.has(third)) return true;
  }
  if (TEST_SUBCOMMANDS.has(first) && TEST_SUBCOMMANDS.get(first) === second) return true;
  if (first === 'uv' && second === 'run' && third === 'pytest') return true;
  if (first === 'node' && second === '--test') return true;
  return (first === 'python' || first === 'python3') && second === '-m' && third === 'pytest';
}

/**
 * The state fields that a finished Bash call sets: `lastRedAt` for a failed test run, `lastGreenAt` for a test run without a
 * failure. `failed` is true when the PostToolUseFailure event came, or the output carries Claude Code's failed-exit line (the
 * caller decides; see post-tool-verifier.mjs). A PostToolUse event without a failure marker is an exit code 0: Claude Code
 * reports a non-zero exit as a failure.
 */
export function tddFieldsOfBash(command, { failed }) {
  if (!isTestCommand(command)) return [];
  return failed ? ['lastRedAt'] : ['lastGreenAt'];
}

/** The parsed state file; a missing, unreadable or malformed file is an empty state. */
export function readTddState(path) {
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    return state !== null && typeof state === 'object' && !Array.isArray(state) ? state : {};
  } catch {
    return {};
  }
}

/** Sets `fields` to one new stamp under the state lock. Returns true when the write happened. Never throws. */
export function recordTddFields(path, fields) {
  if (fields.length === 0) return false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const locked = withStateFileLockSync(path, () => {
      const state = readTddState(path);
      const floor = Math.max(0, ...TDD_FIELDS.map((key) => (isStamp(state[key]) ? state[key] : 0)));
      const stamp = Math.max(Date.now(), floor + 1);
      for (const key of fields) state[key] = stamp;
      atomicWriteFileSync(path, JSON.stringify(state, null, 2));
    });
    return locked.acquired === true;
  } catch {
    return false;
  }
}
