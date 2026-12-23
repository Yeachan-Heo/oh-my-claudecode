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
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';
import { bashWriteTargets, anyPathJudge } from './bash-write-targets.mjs';
import { resolveTddRulesRoot } from './state-root.mjs';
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

/**
 * The paths (relative to cwd, '/' separated) that a Bash command writes inside cwd, in command order. The targets the scanner cannot
 * read to its end are not listed: they pass, as the guard reads nothing it cannot read.
 */
export function bashWriteRels(command, cwd) {
  if (typeof command !== 'string' || command.trim() === '' || typeof cwd !== 'string') return [];
  const rels = [];
  for (const target of bashWriteTargets(tokenizeBash(command), { cwd, judge: anyPathJudge })) {
    if (target.unread) continue;
    const rel = relative(cwd, target.path);
    if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) continue;
    rels.push(rel.split(sep).join('/'));
  }
  return rels;
}

// The hardening keeps every path a command names, the metadata changes too: chmod, touch and the other metadata commands change the guard files as well.
const hardeningJudge = { ...anyPathJudge, keep: () => true };

// The judge of the file edit claims (OMC_FILE_LOCKS=1): the hardening's paths, with the file that a copy or move writes into a directory named after
// its source, and no claim of the directory of an archive extraction (bash-write-targets.mjs, namesEntries).
const claimJudge = {
  ...hardeningJudge,
  namesEntries: true,
  isDirectory: (path) => {
    try { return statSync(path).isDirectory(); } catch { return false; }
  },
  exists: (path) => {
    try { statSync(path); return true; } catch { return false; }
  },
};

/** The paths a Bash command claims for the file edit claims, as `{what, path}`; the unread ones are not listed. */
export function absoluteClaimTargets(data, cwd) {
  if (typeof cwd !== 'string') return [];
  const command = data?.tool_input?.command ?? data?.toolInput?.command;
  if (typeof command !== 'string' || command.trim() === '') return [];
  return bashWriteTargets(tokenizeBash(command), { cwd, judge: claimJudge }).filter((t) => !t.unread).map((t) => ({ what: t.what, path: t.path }));
}

/**
 * The writes of a write tool call (Write, Edit, MultiEdit, NotebookEdit) or a Bash command, whatever their place, as `{what, path}`: `what` is the
 * command the scanner found (the tool name for a write tool), `path` an absolute path. The Bash targets the scanner cannot read to its end are not
 * listed. Other tools write nothing and give no path.
 */
export function absoluteWriteTargets(toolName, data, cwd) {
  if (typeof cwd !== 'string') return [];
  if (toolName === 'Bash') {
    const command = data?.tool_input?.command ?? data?.toolInput?.command;
    if (typeof command !== 'string' || command.trim() === '') return [];
    return bashWriteTargets(tokenizeBash(command), { cwd, judge: hardeningJudge }).filter((t) => !t.unread).map((t) => ({ what: t.what, path: t.path }));
  }
  const targets = [];
  for (const input of [data?.tool_input, data?.toolInput]) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) continue;
    for (const field of WRITE_PATH_FIELDS) {
      const value = input[field];
      if (typeof value === 'string' && value.trim() !== '') targets.push({ what: toolName, path: resolve(cwd, value) });
    }
  }
  return targets;
}

/** The first write of a tool call or a Bash command that the hardening refuses (isTddStatePath), as `{what, path}`, or null. */
export function tddStateTarget(toolName, data, cwd, { rulesDir, stateRoot }) {
  return absoluteWriteTargets(toolName, data, cwd).find((target) => isTddStatePath(target.path, { rulesDir, stateRoot, what: target.what })) ?? null;
}

// True when `path` is `dir` or lies under it.
const within = (path, dir) => {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};

// The commands that remove or move the path they name: a directory above the guard files is then removed or moved with them. A copy, an
// extraction or a find -exec enters a directory and writes names of its own, so the directory it enters is not refused (HOOKS.md, Hardening).
const REMOVING_WHATS = new Set(['rm', 'unlink', 'rmdir', 'shred', 'mv', 'find -delete']);
const GLOB_CHARS = /[*?[{]/;

/**
 * True for a path that the hooks and omc tdd-guard alone change: the rules directory `rulesDir` and its files; every tdd-guard*.json under the
 * state directory <stateRoot>/state (the session file and the legacy file); the session directories <stateRoot>/state/sessions and
 * <stateRoot>/state/sessions/<id>; the roots themselves (the rules root, the state root, <stateRoot>/state) and every `.omc` directory of any
 * project (a hook run from a subdirectory outside git reads the rules of its own `.omc`, so the name is what protects them); and any path
 * with a `.omc/tdd-guard` part. It is also true for a directory above one of these when `what` (the command the scanner found) removes or moves
 * it, and for a glob that could name one of them. `stateRoot` is the state root of the hook (resolveOmcStateRoot); `rulesDir` is the directory
 * of the rules (resolveTddRulesRoot + tdd-guard).
 */
export function isTddStatePath(absolutePath, { rulesDir, stateRoot, what }) {
  const rulesRoot = dirname(rulesDir);
  const stateDir = join(stateRoot, 'state');
  const sessionsDir = join(stateDir, 'sessions');
  if (GLOB_CHARS.test(absolutePath)) return globMayNameGuard(absolutePath, rulesRoot, stateRoot);
  if (within(absolutePath, rulesDir)) return true;
  if (within(absolutePath, stateDir) && /^tdd-guard.*\.json$/.test(basename(absolutePath))) return true;
  if (within(absolutePath, sessionsDir) && relative(sessionsDir, absolutePath).split(sep).length <= 1) return true;
  if (absolutePath === rulesRoot || absolutePath === stateRoot || absolutePath === stateDir || basename(absolutePath) === '.omc') return true;
  if (absolutePath.split(sep).some((part, i, parts) => part === '.omc' && parts[i + 1] === 'tdd-guard')) return true;
  if (what !== undefined && !REMOVING_WHATS.has(what)) return false;
  return [rulesRoot, rulesDir, stateRoot, stateDir, sessionsDir].some((dir) => dir !== absolutePath && within(dir, absolutePath));
}

// A glob that could name a guard path: its literal part is inside a `.omc` tree, or it lies above one and its first glob segment can be
// `.omc` (`*`, `.om?`, `.*`). A bracket or a brace is not modelled, so above a `.omc` it is refused too. The scanner expands no glob.
function globMayNameGuard(path, rulesRoot, stateRoot) {
  const parts = path.split(sep);
  const at = parts.findIndex((part) => GLOB_CHARS.test(part));
  const base = parts.slice(0, at).join(sep) || sep;
  if (within(base, rulesRoot) || within(base, stateRoot)) return true;
  const aboveOmc = [rulesRoot, stateRoot].some((dir) => dir !== base && within(dir, base));
  return aboveOmc && (/[[{]/.test(parts[at]) || globToRegExp(parts[at]).test('.omc'));
}

// The rules of the guard: <rules root>/tdd-guard/rules.json (the rules root: resolveTddRulesRoot), read by every decision. A field the file
// has replaces the default field of the same name. testPaths, ignore: globs over the path relative to the project ('/' separated; `*` is one segment, `**` any number).
// sourceExt: the extensions of the guarded source files.
export const DEFAULT_TDD_RULES = Object.freeze({
  testPaths: ['**/*.test.*', '**/*.spec.*', '**/*_test.go', '**/test_*.py', '**/*_test.py', '**/test/**', '**/tests/**', '**/__tests__/**', '**/spec/**', '**/e2e/**', '**/__mocks__/**', '**/fixtures/**'],
  sourceExt: [...SOURCE_EXTENSIONS],
  ignore: ['**/.omc/**', '**/*.config.*', '**/*.d.ts'],
});
const RULE_FIELDS = new Set(Object.keys(DEFAULT_TDD_RULES));

/** The regular expression of a glob of the rules (see DEFAULT_TDD_RULES). */
function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { out += '(?:.*/)?'; i += 2; } else { out += '.*'; i += 1; }
    } else if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** The rules of the project: the defaults with the fields of rules.json, and the reason when the file is not usable (defaults then). */
export function readTddRules(rulesRoot) {
  const path = join(rulesRoot, 'tdd-guard', 'rules.json');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT' ? { rules: DEFAULT_TDD_RULES, error: null } : { rules: DEFAULT_TDD_RULES, error: 'rules.json cannot be read' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { rules: DEFAULT_TDD_RULES, error: 'rules.json is not valid JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { rules: DEFAULT_TDD_RULES, error: 'rules.json is not an object' };
  const unknown = Object.keys(parsed).find((key) => !RULE_FIELDS.has(key));
  if (unknown !== undefined) return { rules: DEFAULT_TDD_RULES, error: `rules.json has an unknown field "${unknown.slice(0, 80)}"` };
  const bad = Object.keys(parsed).find((key) => !Array.isArray(parsed[key]) || parsed[key].some((item) => typeof item !== 'string'));
  if (bad !== undefined) return { rules: DEFAULT_TDD_RULES, error: `rules.json field "${bad}" is not a list of strings` };
  return { rules: { ...DEFAULT_TDD_RULES, ...parsed }, error: null };
}

/** The compiled rules: the glob lists as regular expressions, so one decision compiles them once. */
function compiledRules(rules) {
  return { ...rules, testRes: rules.testPaths.map(globToRegExp), ignoreRes: rules.ignore.map(globToRegExp), exts: new Set(rules.sourceExt) };
}

/** A test file: the path (relative, '/' separated) matches a testPaths glob. */
export function isTestPath(rel, rules = DEFAULT_TDD_RULES) {
  return compiledRules(rules).testRes.some((re) => re.test(rel));
}

/** A source file that the order rule guards: a sourceExt extension, not ignored, not a test. */
export function isGuardedSource(rel, rules = DEFAULT_TDD_RULES) {
  const compiled = compiledRules(rules);
  if (!compiled.exts.has(extname(rel.split('/').pop()))) return false;
  if (compiled.ignoreRes.some((re) => re.test(rel))) return false;
  return !compiled.testRes.some((re) => re.test(rel));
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
export function tddFieldsOfWrite(data, cwd, rules = DEFAULT_TDD_RULES) {
  const rel = relativeWritePath(data, cwd);
  return rel !== null && isTestPath(rel, rules) ? ['lastTestEditAt'] : [];
}

/**
 * The state fields that a Bash command sets as a test edit: `lastTestEditAt` when one of its write targets is a test file, as a Write of
 * that file sets it. The exit code is not read: a command that writes a test file and then fails (the test run in the same command) has
 * still written it, and the refusal of the next source write would otherwise name a test that the model did write.
 */
export function tddFieldsOfBashWrite(command, cwd, rules = DEFAULT_TDD_RULES) {
  return bashWriteRels(command, cwd).some((rel) => isTestPath(rel, rules)) ? ['lastTestEditAt'] : [];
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

/** The three rules that the model check (tdd-model-guard.mjs) applies, the text of instructions.md by default. */
export const DEFAULT_TDD_INSTRUCTIONS = [
  '1. It implements behaviour that no failing test asks for yet.',
  '2. It implements more than the failing test requires.',
  '3. It adds more than one new test at once.',
].join('\n') + '\n';

/** The rules of the model check from <rules root>/tdd-guard/instructions.md, or null when the file is absent or empty. */
export function readTddInstructions(rulesRoot) {
  try {
    const text = readFileSync(join(rulesRoot, 'tdd-guard', 'instructions.md'), 'utf8').trim();
    return text === '' ? null : text;
  } catch {
    return null;
  }
}

/**
 * Writes the default rules.json and instructions.md under the rules root of the project (`omc tdd-guard init`, resolveTddRulesRoot). A file
 * that exists is kept as it is. Returns one entry per file: { path, created }.
 */
export async function writeTddGuardDefaults(projectDir) {
  const dir = join(await resolveTddRulesRoot(projectDir), 'tdd-guard');
  mkdirSync(dir, { recursive: true });
  const files = [
    ['rules.json', `${JSON.stringify(DEFAULT_TDD_RULES, null, 2)}\n`],
    ['instructions.md', DEFAULT_TDD_INSTRUCTIONS],
  ];
  return files.map(([name, text]) => {
    const path = join(dir, name);
    try {
      writeFileSync(path, text, { flag: 'wx' });
      return { path, created: true };
    } catch (error) {
      if (error?.code === 'EEXIST') return { path, created: false };
      throw error;
    }
  });
}
