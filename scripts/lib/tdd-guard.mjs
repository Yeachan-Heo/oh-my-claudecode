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
import { editFileTargets } from './edit-file-targets.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';
import { bashWriteTargets, anyPathJudge } from './bash-write-targets.mjs';
import { patchTargetsOf, patchWrittenTargetsOf, patchWriterRoot } from './patch-targets.mjs';
import { maskSecretLiterals } from './secret-mask.mjs';
import { tokenizeBash, wordValue } from './shell-parse.mjs';
import { resolveTddRulesRoot } from './state-root.mjs';

export const TDD_STATE_NAME = 'tdd-guard';
export const TDD_STATE_FILE = 'tdd-guard.json';
export const TDD_FIELDS = ['skillAt', 'lastTestEditAt', 'lastRedAt', 'lastGreenAt'];

// Background test commands started with run_in_background are kept until a TaskOutput result or a read of their output file
// reports completion. The map lives beside the stamps in tdd-guard.json and is bounded so a long session cannot grow it without limit.
const BACKGROUND_TESTS_FIELD = 'backgroundTests';
const BACKGROUND_TESTS_MAX = 20;
const BACKGROUND_TASK_ID_PATTERN = /(?:background.*?\b(?:id|ID)\b|bash_id|task_id)[:=]\s*([a-zA-Z0-9_-]+)/i;
const TASK_OUTPUT_TASK_ID_PATTERN = /<task[-_]id>\s*([^<\s]+)\s*<\/task[-_]id>/i;
const TASK_OUTPUT_STATUS_PATTERN = /<status>\s*([^<\s]+)\s*<\/status>/i;
const TASK_OUTPUT_NON_TERMINAL = new Set(['running', 'pending', 'in_progress', 'in-progress', 'queued', 'starting', 'created']);
const BACKGROUND_OUTPUT_PATH_PATTERNS = [
  /Output is being written to:\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>]+))/i,
  /(?:output[-_ ]?file|output path)\s*[:=]\s*(?:"([^"]+)"|'([^']+)'|(\S+))/i,
];

const MODES = new Map([
  ['1', { strict: false, needsSkill: true }],
  ['strict', { strict: true, needsSkill: true }],
  ['always', { strict: false, needsSkill: false }],
  ['always-strict', { strict: true, needsSkill: false }],
]);

// The tools that write a file. The PreToolUse guard refuses them and the PostToolUse recorder sets the state for them (isTddWriteCall).
const TDD_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// The MCP write tools of the patch group, by bare name (the name without its server prefix): they name their files in path fields or
// patch headers. apply_patch_undo is not one: it names no file, so the guard cannot judge its target.
const TDD_PATCH_WRITE_TOOLS = new Set(['apply_patch', 'text_edit', 'edit_file']);
// The MCP write tools of this plugin (server `t`), by bare name: a call of the patch group always writes, ast_grep_replace writes only with
// dryRun false (its default is true), lsp_rename only with apply true and OMC_LSP_APPLY=1 (lsp/apply-edit.ts lspApplyEnabled), and
// lsp_replace_symbol whenever OMC_LSP_APPLY=1 (it has no apply flag and refuses without the variable).
const TDD_MCP_WRITE_TOOLS = new Map([
  ['apply_patch', () => true],
  ['text_edit', () => true],
  ['edit_file', () => true],
  ['ast_grep_replace', (input) => input.dryRun === false],
  ['lsp_rename', (input) => input.apply === true && process.env.OMC_LSP_APPLY === '1'],
  ['lsp_replace_symbol', () => process.env.OMC_LSP_APPLY === '1'],
]);

/** The bare name of a tool: an MCP name without its server prefix (mcp__plugin_oh-my-claudecode_t__apply_patch is apply_patch). */
function bareToolName(toolName) {
  return typeof toolName === 'string' && toolName.startsWith('mcp__') ? toolName.slice(toolName.lastIndexOf('__') + 2) : toolName;
}

/** True when a tool call writes a file the guard tracks: a write tool of TDD_WRITE_TOOLS, or an MCP write of this plugin. */
export function isTddWriteCall(toolName, toolInput) {
  if (TDD_WRITE_TOOLS.has(toolName)) return true;
  const writes = TDD_MCP_WRITE_TOOLS.get(bareToolName(toolName));
  return writes !== undefined && writes(toolInput && typeof toolInput === 'object' ? toolInput : {});
}

const WRITE_PATH_FIELDS = ['file_path', 'filePath', 'notebook_path', 'path', 'file'];
const TEST_DIRS = new Set(['test', 'tests', 'Tests', '__tests__', 'spec', 'e2e', '__mocks__', 'fixtures', 'androidTest']);
// A .NET test project directory (MyApp.Tests, MyApp.UnitTests).
const TEST_PROJECT_DIR = /\.[A-Za-z0-9]*Tests$/;
// Test file names. The capital T after a lower-case letter or digit keeps Latest.cs and Contest.java out; a Java, Kotlin, PHP,
// .NET or Swift test is named FooTest or FooTests.
const TEST_FILE_PATTERNS = [
  /\.test\./, /\.spec\./, /_test\.go$/, /^test_.*\.py$/, /_test\.py$/,
  /[a-z0-9]Tests?\.(?:cs|swift|java|kt|php)$/,
  /^conftest\.py$/, /^(?:vitest|jest|test|playwright|mocha|global)\.setup\.[cm]?[jt]sx?$/, /^setupTests\.[cm]?[jt]sx?$/,
];
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.rb', '.php', '.cs', '.c', '.cc', '.cpp', '.h', '.hpp', '.swift', '.scala']);

export const ORDER_REFUSAL = '[TDD GUARD] write the failing test first: no test file was edited since the last green test run. '
  + 'Edit the test for this change, run it and watch it fail, then change the source.';
export const ORDER_REFUSAL_FIRST = '[TDD GUARD] write the failing test first: no test file was edited yet. '
  + 'Edit the test for this change, run it and watch it fail, then change the source.';
export const STRICT_REFUSAL = '[TDD GUARD] run the test and watch it fail first: the last red run is older than the last test edit or the last green run. '
  + 'Run the test command directly, without a pipe (|), || or ; and without a redirect to a file (2>&1 is fine), so that its failure is recorded. '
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

/** The root TDD paths are classified against: the nearest ancestor of the hook cwd that holds a .git entry (a directory or
 * a worktree file), else the cwd itself. A payload cwd in a repository subdirectory still sees its siblings inside the root. */
export function tddProjectRoot(cwd) {
  const start = resolve(cwd);
  let dir = start;
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

/** Path of a write relative to the project root, '/' separated; '.' for the root. A write that names no path targets the working
 * directory (ast_grep_replace defaults its path to '.'). Null when the path lies outside the root. */
export function relativeWritePath(data, cwd) {
  const root = tddProjectRoot(cwd);
  const named = [data?.tool_input, data?.toolInput]
    .filter((input) => input !== null && typeof input === 'object' && !Array.isArray(input))
    .flatMap((input) => WRITE_PATH_FIELDS.map((field) => input[field]))
    .find((value) => typeof value === 'string' && value.trim() !== '');
  const rel = relative(root, resolve(cwd, named ?? '.'));
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel === '' ? '.' : rel.split(sep).join('/');
}

/**
 * The paths (relative to the project root, '/' separated) that a Bash command writes inside it, in command order; a relative target is
 * resolved against cwd. The targets the scanner cannot read to its end are not listed: they pass, as the guard reads nothing it cannot read.
 * With contentOnly, a removal (REMOVAL_TARGET) is not listed: it leaves no content to write.
 */
export function bashWriteRels(command, cwd, { contentOnly = false } = {}) {
  if (typeof command !== 'string' || command.trim() === '' || typeof cwd !== 'string') return [];
  const root = tddProjectRoot(cwd);
  const rels = [];
  for (const target of bashWriteTargets(tokenizeBash(command), { cwd, judge: anyPathJudge })) {
    if (target.unread || (contentOnly && REMOVAL_TARGET.test(target.what))) continue;
    const rel = relative(root, target.path);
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
 * The writes of a write tool call (isTddWriteCall) or a Bash command, whatever their place, as `{what, path}`: `what` is the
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
  // A patch call also names the files of its patch headers, an edit_file call those of its sections, resolved against the root the patch writer uses.
  const patch = TDD_PATCH_WRITE_TOOLS.has(bareToolName(toolName));
  const root = patch ? patchWriterRoot(cwd) : cwd;
  const targets = [];
  for (const input of [data?.tool_input, data?.toolInput]) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) continue;
    for (const value of [...WRITE_PATH_FIELDS.map((field) => input[field]), ...(patch ? patchTargetsOf(input) : []), ...editPaths(toolName, input)]) {
      if (typeof value === 'string' && value.trim() !== '') targets.push({ what: toolName, path: resolve(root, value) });
    }
    for (const value of patchTargetsOf(input)) targets.push({ what: toolName, path: resolve(patchWriterRoot(cwd), value) });
  }
  return targets;
}

/** The first write of a tool call or a Bash command that the hardening refuses (isTddStatePath), as `{what, path}`, or null. */
export function tddStateTarget(toolName, data, cwd, { rulesDir, stateRoot }) {
  const literal = toolName !== 'Bash';
  return absoluteWriteTargets(toolName, data, cwd).find((target) => isTddStatePath(target.path, { rulesDir, stateRoot, what: target.what, literal })) ?? null;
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
 * it, and for a glob that could name one of them. `literal` is true for the path of a write tool: the name is taken as it is, so its brackets
 * and braces are not glob syntax; a Bash word (`literal` false) is matched as a glob. `stateRoot` is the state root of the hook
 * (resolveOmcStateRoot); `rulesDir` is the directory of the rules (resolveTddRulesRoot + tdd-guard).
 */
export function isTddStatePath(absolutePath, { rulesDir, stateRoot, what, literal = false }) {
  const rulesRoot = dirname(rulesDir);
  const stateDir = join(stateRoot, 'state');
  const sessionsDir = join(stateDir, 'sessions');
  if (!literal && GLOB_CHARS.test(absolutePath)) return globMayNameGuard(absolutePath, rulesRoot, stateRoot);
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
// While testPaths holds every default glob, the built-in detection (isDefaultTestPath) applies too: it also knows Tests/, androidTest/,
// *.Tests project directories, FooTest.java and the other JVM, .NET, PHP and Swift names, conftest.py and the test setup files.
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

// The default test rules: they also match what globs cannot say (FooTests.java, MyApp.Tests/).
function isDefaultTestPath(rel) {
  const parts = rel.split('/');
  const name = parts[parts.length - 1];
  if (parts.some((part) => TEST_DIRS.has(part) || TEST_PROJECT_DIR.test(part))) return true;
  return TEST_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

/** A test file: the path (relative, '/' separated) matches a testPaths glob. With the default list the built-in names and
 * directories decide, a test directory itself included. */
export function isTestPath(rel, rules = DEFAULT_TDD_RULES) {
  if (rules.testPaths.join('\n') === DEFAULT_TDD_RULES.testPaths.join('\n')) return isDefaultTestPath(rel);
  // A list that keeps every default glob and adds its own keeps the built-in names (FooTests.java, MyApp.Tests/) as well.
  if (DEFAULT_TDD_RULES.testPaths.every((glob) => rules.testPaths.includes(glob)) && isDefaultTestPath(rel)) return true;
  return compiledRules(rules).testRes.some((re) => re.test(rel));
}

/** A source file that the order rule guards: a sourceExt extension, not ignored, not a test. */
export function isGuardedSource(rel, rules = DEFAULT_TDD_RULES) {
  const compiled = compiledRules(rules);
  if (!compiled.exts.has(extname(rel.split('/').pop()))) return false;
  if (compiled.ignoreRes.some((re) => re.test(rel))) return false;
  return !isTestPath(rel, rules);
}

function isDirectoryPath(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** True when the rules refuse a write to `rel` (relative to `root`): a source file (isGuardedSource), or a write of an ast-grep or LSP
 * tool to a directory or a pattern (the built-in writers and the patch group name files). A pattern (`src/**`, `src/*.Core`) and a path without an extension are refused; a path with an extension is refused only when
 * it is a directory on disk (`src/MyApp.Core`), checked with statSync. Test files, test directories and the directories that an ignore or
 * testPaths glob names are not guarded. */
export function isGuardedWrite(toolName, rel, root, rules = DEFAULT_TDD_RULES) {
  if (isGuardedSource(rel, rules)) return true;
  if (TDD_WRITE_TOOLS.has(toolName) || TDD_PATCH_WRITE_TOOLS.has(bareToolName(toolName))) return false;
  // A directory named by a glob (gen/**, tests/**) is matched with its trailing slash, as the glob names the files under it.
  const dir = `${rel}/`;
  if (rel.split('/').includes('.omc') || isTestPath(rel, rules) || isTestPath(dir, rules) || compiledRules(rules).ignoreRes.some((re) => re.test(dir))) return false;
  const name = basename(rel);
  if (name.includes('*') || extname(name) === '') return true;
  return isDirectoryPath(join(root, rel));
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

/** The project-relative paths ('/' separated) that a write call names. A built-in writer or an ast-grep or LSP tool names one
 * (relativeWritePath). A patch or text call names its path fields and the files of its patch headers, resolved against the project
 * root as the MCP writer resolves them. Paths outside the root are left out. */
export function tddWriteTargets(toolName, data, cwd) {
  return tddTargets(toolName, data, cwd, patchTargetsOf);
}

// The targets of tddWriteTargets. patchPaths gives the files a patch input names (all of its headers, or only the written ones).
function tddTargets(toolName, data, cwd, patchPaths) {
  if (!TDD_PATCH_WRITE_TOOLS.has(bareToolName(toolName))) {
    const rel = relativeWritePath(data, cwd);
    return rel === null ? [] : [rel];
  }
  const root = patchWriterRoot(cwd);
  const inputs = [data?.tool_input, data?.toolInput].filter((input) => input !== null && typeof input === 'object' && !Array.isArray(input));
  const values = inputs.flatMap((input) => [...WRITE_PATH_FIELDS.map((field) => input[field]), ...patchPaths(input), ...editPaths(toolName, input)]);
  const rels = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.trim() === '') continue;
    const rel = relative(root, resolve(root, value));
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    rels.push(rel.split(sep).join('/'));
  }
  return rels;
}

// The files the sections of an edit_file call name.
function editPaths(toolName, input) {
  return bareToolName(toolName) === 'edit_file' && typeof input.input === 'string' ? editFileTargets(input.input) : [];
}

/** The state fields that a successful write (isTddWriteCall) sets: `lastTestEditAt` when one of its paths is a test file. */
export function tddFieldsOfWrite(toolName, data, cwd, rules = DEFAULT_TDD_RULES) {
  return tddTargets(toolName, data, cwd, patchWrittenTargetsOf).some((rel) => isTestPath(rel, rules)) ? ['lastTestEditAt'] : [];
}

/** The `what` of a bashWriteTargets target that removes a path: rm, unlink, rmdir, find -delete, or find or xargs given one of them. */
export const REMOVAL_TARGET = /^(?:rm|unlink|rmdir|find -delete|(?:find -exec|xargs) (?:rm|unlink|rmdir))$/;

/**
 * The state fields that a Bash command sets as a test edit: `lastTestEditAt` when one of its write targets is a test file, as a Write of
 * that file sets it. A removal of a test file is not an edit (it leaves no content), so `rm` does not set it. The exit code is not read: a
 * command that writes a test file and then fails (the test run in the same command) has still written it, and the refusal of the next
 * source write would otherwise name a test that the model did write.
 */
export function tddFieldsOfBashWrite(command, cwd, rules = DEFAULT_TDD_RULES) {
  return bashWriteRels(command, cwd, { contentOnly: true }).some((rel) => isTestPath(rel, rules)) ? ['lastTestEditAt'] : [];
}

const TEST_RUNNERS = new Set(['vitest', 'jest', 'pytest', 'phpunit', 'rspec']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
// Tool and subcommand pairs whose subcommand is the test run (go test, make test, ./gradlew test ...).
const TEST_SUBCOMMANDS = new Map([
  ['go', 'test'], ['cargo', 'test'], ['dotnet', 'test'], ['deno', 'test'], ['mvn', 'test'],
  ['make', 'test'], ['gradle', 'test'], ['./gradlew', 'test'],
]);

// Tools with leading options between the tool and its subcommand (`npm --silent test`, `pnpm --filter x test`, `mvn -q test`), with the
// options that take a value. Their options are skipped.
const OPTION_TOOLS = new Map([
  ['npm', ['--prefix', '-w', '--workspace']], ['pnpm', ['--filter', '-F', '--dir', '-C']], ['yarn', ['--cwd']], ['bun', []],
  ['npx', ['-p', '--package']], ['bunx', ['--package']], ['mvn', ['-f', '-pl', '-P', '-s', '-rf']], ['make', ['-C', '-f']],
  ['./gradlew', ['-p']], ['gradle', ['-p']], ['cargo', []], ['dotnet', []],
]);
// Wrappers that run the command after them: `poetry run pytest`, `bundle exec rspec`, `uv run pytest`.
const RUN_WRAPPERS = new Map([['poetry', ['run']], ['bundle', ['exec']], ['uv', ['run']]]);
const TIMEOUT_VALUE_FLAGS = new Set(['-k', '-s', '--kill-after', '--signal']);

function skipLeadingOptions(args, valueFlags) {
  let i = 0;
  while (i < args.length && (args[i].startsWith('-') || args[i].startsWith('+'))) {
    i += valueFlags.includes(args[i]) ? 2 : 1;
  }
  return args.slice(i);
}

/** The words of a test command without its wrappers (`timeout N`, `poetry run`, `yarn <runner>`) and leading options. */
function unwrapTestWords(words) {
  let rest = words;
  if (rest[0] === 'timeout') {
    let i = 1;
    while (i < rest.length && rest[i].startsWith('-')) i += TIMEOUT_VALUE_FLAGS.has(rest[i]) ? 2 : 1;
    if (i < rest.length && /^\d+(?:\.\d+)?[smhd]?$/.test(rest[i])) rest = rest.slice(i + 1);
  }
  if (RUN_WRAPPERS.get(rest[0])?.includes(rest[1])) rest = rest.slice(2);
  if (OPTION_TOOLS.has(rest[0])) rest = [rest[0], ...skipLeadingOptions(rest.slice(1), OPTION_TOOLS.get(rest[0]))];
  if (rest[0] === 'yarn' && TEST_RUNNERS.has(rest[1])) rest = rest.slice(1);
  return rest;
}

function isCompileOnlyTestInvocation(words) {
  if (words.some((word) => word === '--no-run' || word.startsWith('--no-run='))) return true;
  if (words[0] === 'go' && words[1] === 'test') {
    const args = words.slice(2);
    if (args.includes('-c')) return true;
    // `go test -list <regexp>` and `-list=<regexp>` run nothing; `go help testflag` says no test is run.
    if (args.some((word) => word === '-list' || word.startsWith('-list='))) return true;
  }
  if (words.includes('pytest') && words.some((word) => word === '--collect-only' || word === '--co')) return true;
  if (words.some((word) => word === '--listTests' || word === '--list-tests' || word === '--listTests=true' || word === '--list-tests=true')) return true;
  // A help-only invocation prints usage and runs nothing (`node --test --help`, `go test -h`, `pytest --help`).
  if (words.some((word) => word === '--help' || word === '-h')) return true;
  // `--version` prints the version and `vitest list` prints the test names: neither runs a test.
  if (words.some((word) => word === '--version')) return true;
  const runner = words.findIndex((word) => TEST_RUNNERS.has(word));
  if (runner >= 0 && words[runner] === 'vitest' && words[runner + 1] === 'list') return true;
  return false;
}

/**
 * True for a single test command: the runners of the test list (npm test, npm run test, pnpm exec vitest, npx vitest, go test,
 * cargo test, bun test, uv run pytest, make test, pytest ...). A leading `cd <dir> &&` is allowed, since the exit code is then the
 * test's. Any other shell operator (a pipe, ||, ;, &, a subshell, a further &&) makes it not one: its exit code is not the test's. A file descriptor duplication (`2>&1`) is allowed; a redirection to a file makes it not one.
 */
export function isTestCommand(command) {
  if (typeof command !== 'string') return false;
  const source = command.trim();
  if (source === '') return false;
  const { tokens, errors } = tokenizeBash(source);
  if (errors.length > 0) return false;
  const cdPrefix = tokens.length >= 3
    && tokens[0].type === 'word' && wordValue(tokens[0], source) === 'cd'
    && tokens[1].type === 'word'
    && tokens[2].type === 'op' && tokens[2].value === '&&';
  const body = cdPrefix ? tokens.slice(3) : tokens;
  const words = [];
  for (let i = 0; i < body.length; i += 1) {
    const token = body[i];
    if (token.type === 'op') return false;
    if (token.type === 'redir') {
      // A file descriptor duplication (2>&1) keeps the exit code of the test; its digits are the target, not an argument.
      // A redirection to a file is not a test run.
      const target = body[i + 1];
      if ((token.value !== '>&' && token.value !== '<&') || target?.type !== 'word' || !/^\d+$/.test(String(wordValue(target, source) ?? ''))) return false;
      i += 1;
      continue;
    }
    if (token.type === 'word') words.push(String(wordValue(token, source) ?? ''));
  }
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  const effective = unwrapTestWords(words);
  const [first, second, third] = effective;
  if (first === undefined) return false;
  if (isCompileOnlyTestInvocation(effective)) return false;
  if (TEST_RUNNERS.has(first)) return true;
  if ((first === 'npx' || first === 'bunx') && TEST_RUNNERS.has(second)) return true;
  if (PACKAGE_MANAGERS.has(first)) {
    if (second === 'test') return true;
    if (second === 'run' && /^test(:|$)/.test(third ?? '')) return true;
    if (second === 'exec' && TEST_RUNNERS.has(third)) return true;
  }
  if (TEST_SUBCOMMANDS.has(first) && TEST_SUBCOMMANDS.get(first) === second) return true;
  if (first === 'node' && second === '--test') return true;
  return (first === 'python' || first === 'python3') && second === '-m' && third === 'pytest';
}

/**
 * The state fields that a finished Bash call sets: `lastRedAt` for a failed test run, `lastGreenAt` for a test run without a
 * failure. `failed` is true when the PostToolUseFailure event came, or the output carries Claude Code's failed-exit line (the
 * caller decides; see post-tool-verifier.mjs). A PostToolUse event without a failure marker is an exit code 0: Claude Code
 * reports a non-zero exit as a failure.
 */
export function tddFieldsOfBash(command, { failed, output }) {
  if (!isTestCommand(command) || tddTestNotRun(output)) return [];
  return failed ? ['lastRedAt'] : ['lastGreenAt'];
}

function taskIdValue(value) {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function taskIdFromObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  for (const key of ['task_id', 'taskId', 'bash_id', 'bashId', 'backgroundTaskId', 'id']) {
    const id = taskIdValue(value[key]);
    if (id) return id;
  }
  return null;
}

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** The output file announced by a Bash background launch, or null when the output names none. */
export function tddBackgroundOutputPathOfLaunch(output) {
  const text = typeof output === 'string' ? output : output && typeof output === 'object' ? JSON.stringify(output) : '';
  for (const pattern of BACKGROUND_OUTPUT_PATH_PATTERNS) {
    const match = text.match(pattern);
    if (!match) continue;
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim().replace(/[.,;:)\]}]+$/, '');
    if (value) return value;
  }
  return null;
}

/** The background task id announced by a Bash launch, or null when the output names none. */
export function tddBackgroundTaskIdOfLaunch(output) {
  const text = typeof output === 'string' ? output : '';
  const match = text.match(BACKGROUND_TASK_ID_PATTERN);
  if (match) return match[1];
  const object = output && typeof output === 'object' ? output : parseObject(text);
  if (!object) return null;
  return taskIdFromObject(object) ?? taskIdFromObject(object.task);
}

/** The task id of a TaskOutput call: the tool input first, otherwise the task id tag of the result. */
export function tddTaskOutputTaskId(input, output = '') {
  const fromInput = taskIdFromObject(input);
  if (fromInput) return fromInput;
  const text = typeof output === 'string' ? output : output && typeof output === 'object' ? JSON.stringify(output) : '';
  const match = text.match(TASK_OUTPUT_TASK_ID_PATTERN);
  if (match) return match[1];
  const object = output && typeof output === 'object' ? output : parseObject(text);
  if (!object) return null;
  return taskIdFromObject(object.task) ?? taskIdFromObject(object);
}

/** The lower-case status of a TaskOutput result, or null when it names none. */
export function tddTaskOutputStatus(output) {
  const text = typeof output === 'string' ? output : output && typeof output === 'object' ? JSON.stringify(output) : '';
  const match = text.match(TASK_OUTPUT_STATUS_PATTERN);
  if (match) return match[1].toLowerCase();
  const object = output && typeof output === 'object' ? output : parseObject(text);
  if (!object) return null;
  const status = taskIdValue(object.status) ?? taskIdValue(object.state) ?? taskIdValue(object.task?.status);
  return status ? status.toLowerCase() : null;
}

/** False while a TaskOutput poll reports a task that is still running. */
export function tddTaskOutputTerminal(status) {
  return !(status && TASK_OUTPUT_NON_TERMINAL.has(status));
}

// No test ran: the runner found no test script or no test files (npm, bun, yarn, vitest, jest). Such a run is neither red nor green,
// unless the same output also shows that tests ran (TEST_EVIDENCE_PATTERNS): a monorepo may print one such line for a package
// without tests and a summary for another package.
const TEST_NOT_RUN_PATTERN = /\bMissing script:|\bScript not found\b|\bCommand \\?"test\\?" not found|\bCouldn't find a script named|\bNo test files found\b|\bNo tests found\b/;
// Evidence that tests ran: a non-zero count of passed or failed tests (a zero count is no evidence), a FAIL or ok line (in a
// JSON-stringified output the line break is the two characters \n), a `--- PASS:` or `--- FAIL:` line (Go), a `test result:` line
// (Cargo), a `Passed!` or `Failed!` line (dotnet) and a `BUILD SUCCESS` or `BUILD FAILED` line (Maven).
const TEST_EVIDENCE_PATTERNS = [
  /\b[1-9]\d*\s+(?:passed|failed|passing|failing)\b/i,
  /(?:^|\\n|\n)\s*(?:FAIL|FAILED|ok)\b/m,
  /^\s*--- (?:PASS|FAIL):/m,
  /\btest result:/i,
  /\b(?:Passed|Failed)!/,
  /\bBUILD (?:SUCCESS|FAILED)\b/,
];

/** True when the output of a test command says that no test ran and shows no evidence that one did. The callers record neither a red nor
 * a green run for it: foreground (tddFieldsOfBash), TaskOutput and the output file of a background run. */
export function tddTestNotRun(output) {
  const text = typeof output === 'string' ? output : output && typeof output === 'object' ? JSON.stringify(output) : '';
  return TEST_NOT_RUN_PATTERN.test(text) && !TEST_EVIDENCE_PATTERNS.some((pattern) => pattern.test(text));
}

/** True when a TaskOutput result reports a failed test command. */
export function tddTaskOutputFailed(output, status) {
  if (tddTestNotRun(output)) return false;
  if (status && /^(?:fail(?:ed|ure)?|error|cancelled|canceled|timeout|timed_out|killed|aborted)$/.test(status)) return true;
  const text = typeof output === 'string' ? output : output && typeof output === 'object' ? JSON.stringify(output) : '';
  if (/^(?:Error: )?Exit code [1-9]\d*\s*$/m.test(text)) return true;
  const object = output && typeof output === 'object' ? output : parseObject(text);
  if (!object) return false;
  if (object.is_error === true || object.isError === true) return true;
  const code = object.exit_code ?? object.exitCode ?? object.code;
  if (typeof code === 'number' && code !== 0) return true;
  const nestedStatus = taskIdValue(object.status) ?? taskIdValue(object.task?.status);
  return Boolean(nestedStatus && /^(?:fail(?:ed|ure)?|error)$/i.test(nestedStatus));
}

const GO_TEST_VALUE_FLAGS = new Set([
  '-run', '-bench', '-benchtime', '-count', '-cpu', '-list', '-parallel', '-timeout', '-tags', '-vet', '-exec', '-o',
  '-coverprofile', '-covermode', '-coverpkg', '-outputdir', '-shuffle', '-skip', '-trace', '-cpuprofile', '-memprofile',
  '-memprofilerate', '-blockprofile', '-blockprofilerate', '-mutexprofile', '-mutexprofilefraction', '-fuzz', '-fuzztime',
  '-fuzzminimizetime', '-gocoverdir', '-buildmode', '-compiler', '-gcflags', '-ldflags', '-asmflags', '-gccgoflags',
  '-installsuffix', '-mod', '-modfile', '-overlay', '-p', '-pkgdir', '-toolexec', '-C',
]);

/** The words of a command without its redirections: `2>&1` and `> file` are not arguments, so their targets are dropped too.
 * Null when the command does not tokenize. */
function commandArgWords(command) {
  const source = command.trim();
  const { tokens, errors } = tokenizeBash(source);
  if (errors.length > 0) return null;
  const words = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'redir') { i += 1; continue; }
    if (token.type === 'word') words.push(String(wordValue(token, source) ?? ''));
  }
  return words;
}

function goTestTargets(command) {
  if (typeof command !== 'string' || !/\bgo\s+test\b/.test(command)) return null;
  const words = commandArgWords(command);
  if (words === null) return null;
  const goIndex = words.indexOf('go');
  if (goIndex < 0 || words[goIndex + 1] !== 'test') return null;
  const args = words.slice(goIndex + 2);
  const targets = [];
  let afterSeparator = false;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (afterSeparator) { targets.push(word); continue; }
    if (word === '--') { afterSeparator = true; continue; }
    if (word === '-args') break;
    if (!word.startsWith('-')) { targets.push(word); continue; }
    if (word.includes('=')) continue;
    if (GO_TEST_VALUE_FLAGS.has(word) && i + 1 < args.length) i += 1;
  }
  return targets;
}

// Custom build tags of the invocation (`-tags`, `--tags`): `go help buildconstraint` counts them among the satisfied
// tags, so a file guarded by `//go:build integration` belongs to the package set of `go test -tags=integration ./...`.
function goInvocationTags(command) {
  if (typeof command !== 'string') return [];
  const words = commandArgWords(command);
  if (words === null) return [];
  const goIndex = words.indexOf('go');
  if (goIndex < 0 || words[goIndex + 1] !== 'test') return [];
  const args = words.slice(goIndex + 2);
  const tags = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--' || word === '-args') break;
    let value = null;
    if (word === '-tags' || word === '--tags') {
      if (i + 1 < args.length) { i += 1; value = args[i]; }
    } else if (word.startsWith('-tags=')) value = word.slice('-tags='.length);
    else if (word.startsWith('--tags=')) value = word.slice('--tags='.length);
    if (value === null) continue;
    for (const tag of value.split(/[,\s]+/)) if (tag) tags.add(tag);
  }
  return [...tags];
}

function isGoMultiPackageTestCommand(command) {
  const targets = goTestTargets(command);
  if (targets === null) return false;
  return targets.some((target) => target.includes('...')) || targets.length > 1;
}

const GOOS_VALUES = new Set(['aix', 'android', 'darwin', 'dragonfly', 'freebsd', 'hurd', 'illumos', 'ios', 'js', 'linux', 'netbsd', 'openbsd', 'plan9', 'solaris', 'wasip1', 'windows']);
const GOARCH_VALUES = new Set(['386', 'amd64', 'arm', 'arm64', 'loong64', 'mips', 'mips64', 'mips64le', 'mipsle', 'ppc64', 'ppc64le', 'riscv64', 's390x', 'wasm']);
const GO_UNIX_OS = new Set(['aix', 'android', 'darwin', 'dragonfly', 'freebsd', 'hurd', 'illumos', 'ios', 'linux', 'netbsd', 'openbsd', 'solaris']);

function currentNodeGoTarget() {
  const platformToGoos = { linux: 'linux', darwin: 'darwin', win32: 'windows', freebsd: 'freebsd', openbsd: 'openbsd', sunos: 'solaris', aix: 'aix' };
  const archToGoarch = { x64: 'amd64', arm64: 'arm64', ia32: '386', arm: 'arm', ppc64: 'ppc64', s390x: 's390x', riscv64: 'riscv64', loong64: 'loong64' };
  return {
    goos: process.env.GOOS || platformToGoos[process.platform] || process.platform,
    goarch: process.env.GOARCH || archToGoarch[process.arch] || process.arch,
  };
}

// The toolchain release minor: `go help buildconstraint` satisfies `go1.1` through the current version, and the same
// toolchain runs the test command being judged. Probed once per hook process; null when it cannot be read.
let goToolchainMinor;
function goToolchainMinorOf() {
  if (goToolchainMinor !== undefined) return goToolchainMinor;
  goToolchainMinor = null;
  try {
    const version = execFileSync('go', ['env', 'GOVERSION'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const match = /^go1\.(\d+)/.exec(String(version).trim());
    if (match) goToolchainMinor = Number(match[1]);
  } catch { /* no toolchain: the module directive below is the fallback */ }
  return goToolchainMinor;
}

// The `go` directive of the nearest go.mod is a sound lower bound for the toolchain (the go command refuses to build a module
// whose language version is newer than its toolchain).
function goDirectiveMinor(directory) {
  let dir = resolve(directory);
  for (let i = 0; i < 64; i += 1) {
    let text;
    try { text = readFileSync(join(dir, 'go.mod'), 'utf8'); } catch {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
      continue;
    }
    const match = /^\s*go\s+1\.(\d+)/m.exec(text);
    return match ? Number(match[1]) : null;
  }
  return null;
}

function goToolchainTags(directory) {
  const minor = goToolchainMinorOf() ?? goDirectiveMinor(directory);
  if (!Number.isSafeInteger(minor) || minor < 1) return [];
  const tags = [];
  for (let n = 1; n <= minor; n += 1) tags.push(`go1.${n}`);
  return tags;
}

function evalGoBuildExpression(expression, tags) {
  const source = expression.trim();
  let index = 0;
  const skip = () => { while (index < source.length && /\s/.test(source[index])) index += 1; };
  const parseOr = () => {
    let value = parseAnd();
    skip();
    while (source.slice(index, index + 2) === '||') {
      index += 2;
      const right = parseAnd();
      value = value || right;
      skip();
    }
    return value;
  };
  const parseAnd = () => {
    let value = parseUnary();
    skip();
    while (source.slice(index, index + 2) === '&&') {
      index += 2;
      const right = parseUnary();
      value = value && right;
      skip();
    }
    return value;
  };
  const parseUnary = () => {
    skip();
    if (source[index] === '!') { index += 1; return !parseUnary(); }
    if (source[index] === '(') {
      index += 1;
      const value = parseOr();
      skip();
      if (source[index] === ')') index += 1;
      return value;
    }
    const start = index;
    while (index < source.length && /[A-Za-z0-9_.]/.test(source[index])) index += 1;
    return tags.has(source.slice(start, index));
  };
  try { return parseOr(); } catch { return true; }
}

function evalLegacyBuildLine(line, tags) {
  return line.trim().split(/\s+/).some((option) => option.split(',').every((term) => {
    const negated = term.startsWith('!');
    const name = negated ? term.slice(1) : term;
    const present = tags.has(name);
    return negated ? !present : present;
  }));
}

function goFileBuildable(fullPath, name, goos, goarch, customTags = []) {
  if (name.startsWith('_') || name.startsWith('.') || !name.endsWith('.go')) return false;
  let base = name.slice(0, -3);
  if (base.endsWith('_test')) base = base.slice(0, -5);
  const parts = base.split('_');
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    if (GOARCH_VALUES.has(last)) {
      if (last !== goarch) return false;
      if (parts.length >= 3 && GOOS_VALUES.has(parts[parts.length - 2]) && parts[parts.length - 2] !== goos) return false;
    } else if (GOOS_VALUES.has(last)) {
      if (last !== goos) return false;
    }
  }
  let header;
  try { header = readFileSync(fullPath, 'utf8').slice(0, 4096); } catch { return true; }
  const tags = new Set([goos, goarch, ...customTags]);
  if (GO_UNIX_OS.has(goos)) tags.add('unix');
  const goBuild = header.match(/^\s*\/\/go:build\s+(.+)$/m);
  if (goBuild) return evalGoBuildExpression(goBuild[1], tags);
  const legacyLines = header.match(/^\s*\/\/\s*\+build\s+(.+)$/gm);
  if (legacyLines && legacyLines.length > 0) {
    for (const legacy of legacyLines) {
      const line = legacy.replace(/^\s*\/\/\s*\+build\s+/, '').trim();
      if (!evalLegacyBuildLine(line, tags)) return false;
    }
  }
  return true;
}

function goPackageDirsUnder(directory, customTags = []) {
  const dirs = new Set();
  const { goos, goarch } = currentNodeGoTarget();
  const tags = [...goToolchainTags(directory), ...customTags];
  const walk = (current) => {
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    let hasGo = false;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === 'vendor' || entry.name === 'testdata' || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
        if (existsSync(join(current, entry.name, 'go.mod'))) continue;
        walk(join(current, entry.name));
      } else if (entry.isFile() && goFileBuildable(join(current, entry.name), entry.name, goos, goarch, tags)) {
        hasGo = true;
      }
    }
    if (hasGo) dirs.add(resolve(current));
  };
  walk(resolve(directory));
  return dirs;
}

function expectedGoPackageCount(command, cwd) {
  const targets = goTestTargets(command);
  if (targets === null) return 0;
  if (targets.length === 0) return 1;
  const effectiveCwd = effectiveTestCwd(command, cwd);
  const customTags = goInvocationTags(command);
  const dirs = new Set();
  const wildcardTargets = targets.filter((target) => target.includes('...'));
  const explicitTargets = targets.filter((target) => !target.includes('...'));
  for (const target of wildcardTargets) {
    const base = target === '...' || target === './...' ? effectiveCwd : resolve(effectiveCwd, target.replace(/\/?\.\.\.$/, ''));
    const found = goPackageDirsUnder(base, customTags);
    for (const dir of found) dirs.add(dir);
    if (found.size === 0) dirs.add(`wildcard:${target}:${base}`);
  }
  for (const target of explicitTargets) {
    dirs.add(target.startsWith('.') || isAbsolute(target) ? resolve(effectiveCwd, target) : `target:${target}`);
  }
  if (wildcardTargets.length > 0 && explicitTargets.length === 0 && dirs.size === 1 && [...dirs][0].startsWith('wildcard:')) return 0;
  return dirs.size;
}

function effectiveTestCwd(command, cwd) {
  const source = command.trim();
  const { tokens, errors } = tokenizeBash(source);
  if (errors.length === 0 && tokens.length >= 3
    && tokens[0].type === 'word' && wordValue(tokens[0], source) === 'cd'
    && tokens[1].type === 'word'
    && tokens[2].type === 'op' && tokens[2].value === '&&') {
    return resolve(cwd, String(wordValue(tokens[1], source) ?? ''));
  }
  return cwd;
}

function cargoTestRoot(command, cwd) {
  if (typeof command !== 'string') return null;
  const source = command.trim();
  const words = commandArgWords(source);
  if (words === null) return null;
  const cargoIndex = words.indexOf('cargo');
  if (cargoIndex < 0 || words[cargoIndex + 1] !== 'test') return null;
  let dir = effectiveTestCwd(source, cwd);
  for (let i = 0; i < 12; i += 1) {
    if (existsSync(join(dir, 'Cargo.toml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return effectiveTestCwd(source, cwd);
}

function cargoTargetSelection(command) {
  const words = commandArgWords(command);
  if (words === null) return null;
  const cargoIndex = words.indexOf('cargo');
  if (cargoIndex < 0 || words[cargoIndex + 1] !== 'test') return null;
  const args = words.slice(cargoIndex + 2);
  const selection = { any: false, allTargets: false, workspace: false, lib: false, doc: false, bins: false, bin: [], tests: false, test: [], examples: false, example: [] };
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    const equals = word.startsWith('--') && word.includes('=') ? word.slice(word.indexOf('=') + 1) : null;
    const flag = equals !== null ? word.slice(0, word.indexOf('=')) : word;
    const takeValue = () => {
      if (equals !== null) return equals;
      if (i + 1 < args.length) { i += 1; return args[i]; }
      return '';
    };
    if (flag === '--lib') { selection.any = true; selection.lib = true; }
    else if (flag === '--doc') { selection.any = true; selection.doc = true; }
    else if (flag === '--bins') { selection.any = true; selection.bins = true; }
    else if (flag === '--bin') { selection.any = true; selection.bin.push(takeValue()); }
    else if (flag === '--tests') { selection.any = true; selection.tests = true; }
    else if (flag === '--test') { selection.any = true; selection.test.push(takeValue()); }
    else if (flag === '--examples') { selection.any = true; selection.examples = true; }
    else if (flag === '--example') { selection.any = true; selection.example.push(takeValue()); }
    else if (flag === '--all-targets') { selection.any = true; selection.allTargets = true; }
    else if (flag === '--workspace' || flag === '--all') { selection.workspace = true; }
  }
  return selection;
}

// Targets declared in Cargo.toml: one entry per `[lib]`, `[[bin]]`, `[[test]]`, `[[example]]` and `[[bench]]` section,
// with the optional `path` or `name` key.
function cargoManifestTargets(root) {
  const targets = { lib: [], bin: [], test: [], example: [], bench: [] };
  let text;
  try { text = readFileSync(join(root, 'Cargo.toml'), 'utf8'); } catch { return targets; }
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\[?\s*(lib|bin|test|example|bench)\s*\]\]?\s*$/.exec(line);
    if (header) { current = { path: null, name: null }; targets[header[1]].push(current); continue; }
    if (/^\s*\[/.test(line)) { current = null; continue; }
    if (!current) continue;
    const path = /^\s*path\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
    if (path) { current.path = path[1] ?? path[2]; continue; }
    const name = /^\s*name\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
    if (name) current.name = name[1] ?? name[2];
  }
  return targets;
}

// Cargo targets of one kind: the auto-discovered locations plus the sections declared in Cargo.toml. A declared path that
// repeats an auto-discovered file counts once.
function cargoTargetKeys(root, manifest, kind, autoDir, acceptFile) {
  const keys = new Set();
  if (autoDir) {
    let entries = [];
    try { entries = readdirSync(join(root, autoDir), { withFileTypes: true }); } catch { /* no auto-discovered targets */ }
    for (const entry of entries) {
      if (entry.isFile() && acceptFile(entry.name)) keys.add(`path:${resolve(root, autoDir, entry.name)}`);
      else if (entry.isDirectory() && existsSync(join(root, autoDir, entry.name, 'main.rs'))) {
        keys.add(`path:${resolve(root, autoDir, entry.name, 'main.rs')}`);
      }
    }
  }
  for (const target of manifest[kind]) {
    if (target.path) keys.add(`path:${resolve(root, target.path)}`);
    else if (target.name) keys.add(`name:${target.name}`);
    else keys.add(`section:${keys.size}`);
  }
  return keys;
}

function expectedCargoPackageSummaryCount(root, selection) {
  const manifest = cargoManifestTargets(root);
  const hasLib = manifest.lib.length > 0 || existsSync(join(root, 'src', 'lib.rs'));
  const binKeys = cargoTargetKeys(root, manifest, 'bin', 'src/bin', (name) => name.endsWith('.rs'));
  if (existsSync(join(root, 'src', 'main.rs'))) binKeys.add(`path:${resolve(root, 'src', 'main.rs')}`);
  const totalBins = binKeys.size;
  const testCount = cargoTargetKeys(root, manifest, 'test', 'tests', (name) => name.endsWith('.rs')).size;
  const exampleCount = cargoTargetKeys(root, manifest, 'example', 'examples', (name) => name.endsWith('.rs')).size;
  const benchCount = cargoTargetKeys(root, manifest, 'bench', 'benches', (name) => name.endsWith('.rs')).size;
  if (!selection.any) {
    let all = hasLib ? 2 : 0; // library unit tests + doctest summary
    all += totalBins + testCount;
    return all;
  }
  if (selection.allTargets) {
    // `cargo test --all-targets` includes lib, bins, examples, tests and benches, but excludes doctests.
    let all = hasLib ? 1 : 0;
    all += totalBins + testCount + exampleCount + benchCount;
    if (selection.doc && hasLib) all += 1;
    return all;
  }
  let count = 0;
  if (selection.lib && hasLib) count += 1;
  if (selection.doc && hasLib) count += 1;
  if (selection.bins) count += totalBins;
  count += selection.bin.length;
  if (selection.tests) {
    // `cargo test --tests` selects every target with `test = true`: the library and binary unit tests as well as the
    // integration test targets, but no doctests, examples or benches (`cargo test --help`).
    if (!selection.lib) count += hasLib ? 1 : 0;
    if (!selection.bins) count += totalBins;
    count += testCount;
  }
  count += selection.test.length;
  if (selection.examples) count += exampleCount;
  count += selection.example.length;
  return count;
}

function cargoWorkspaceManifest(root) {
  let dir = root;
  for (let i = 0; i < 12; i += 1) {
    const manifest = join(dir, 'Cargo.toml');
    try {
      const text = readFileSync(manifest, 'utf8');
      if (/^\s*\[workspace\]\s*$/m.test(text)) return { root: dir, text };
    } catch { /* keep walking */ }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function expandCargoMemberPattern(root, pattern) {
  const results = new Set();
  const segments = pattern.split('/').filter(Boolean);
  const walk = (base, index) => {
    if (index >= segments.length) {
      if (existsSync(join(base, 'Cargo.toml'))) results.add(resolve(base));
      return;
    }
    const segment = segments[index];
    if (!/[?*]/.test(segment)) {
      const next = join(base, segment);
      if (existsSync(next)) walk(next, index + 1);
      return;
    }
    let entries;
    try { entries = readdirSync(base, { withFileTypes: true }); } catch { return; }
    const source = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    const re = new RegExp(`^${source}$`);
    for (const entry of entries) {
      if (entry.isDirectory() && re.test(entry.name)) walk(join(base, entry.name), index + 1);
    }
  };
  walk(root, 0);
  return [...results];
}

function cargoWorkspacePackageRoots(root) {
  const workspace = cargoWorkspaceManifest(root);
  if (!workspace) return null;
  const section = workspace.text.match(/\[workspace\]([\s\S]*?)(?:\n\[[^\]]+\]|$)/)?.[1] ?? '';
  const membersMatch = section.match(/\bmembers\s*=\s*\[([\s\S]*?)\]/);
  if (!membersMatch) return [];
  const patterns = [...membersMatch[1].matchAll(/"([^"]+)"|'([^']+)'/g)].map((match) => match[1] ?? match[2]);
  const roots = new Set();
  for (const pattern of patterns) {
    for (const dir of expandCargoMemberPattern(workspace.root, pattern)) roots.add(dir);
  }
  if (/^\s*\[package\]/m.test(workspace.text)) roots.add(workspace.root);
  return [...roots];
}

function expectedCargoSummaryCount(command, cwd) {
  const root = cargoTestRoot(command, cwd);
  if (!root) return 0;
  const selection = cargoTargetSelection(command);
  if (!selection) return 0;
  let packageRoots = [root];
  if (selection.workspace) {
    const members = cargoWorkspacePackageRoots(root);
    if (members && members.length > 0) packageRoots = members;
  } else {
    try {
      const rootManifest = readFileSync(join(root, 'Cargo.toml'), 'utf8');
      if (!/^\s*\[package\]/m.test(rootManifest)) {
        const members = cargoWorkspacePackageRoots(root);
        if (members && members.length > 0) packageRoots = members;
      }
    } catch { /* keep root */ }
  }
  return packageRoots.reduce((sum, packageRoot) => sum + expectedCargoPackageSummaryCount(packageRoot, selection), 0);
}

/**
 * Stores a background test command under its task id for a later TaskOutput or output-file read. The test is recognized on the command
 * as it ran; the stored command has the stored secret literals (`literals`) masked. The output path stays as it was: a read opens it.
 */
export function recordTddBackgroundTest(path, taskId, command, outputPath = null, literals = []) {
  if (!taskId || !isTestCommand(command)) return false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const locked = withStateFileLockSync(path, () => {
      const state = readTddState(path);
      const current = state[BACKGROUND_TESTS_FIELD];
      const tests = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
      // The test-edit stamp, foreground-run revision and launch order: a foreground edit/run after launch makes
      // the background result stale, while another background completion does not invalidate a newer pending run.
      const sequence = backgroundSequenceOf(state) + 1;
      state.backgroundSequence = sequence;
      tests[taskId] = {
        command: maskSecretLiterals(command, literals),
        testRevision: isStamp(state.lastTestEditAt) ? state.lastTestEditAt : null,
        foregroundRevision: foregroundRevisionOf(state),
        sequence,
        outputPath: typeof outputPath === 'string' && outputPath.trim() ? outputPath.trim() : null,
      };
      const keys = Object.keys(tests);
      for (const stale of keys.slice(0, Math.max(0, keys.length - BACKGROUND_TESTS_MAX))) delete tests[stale];
      state[BACKGROUND_TESTS_FIELD] = tests;
      atomicWriteFileSync(path, JSON.stringify(state, null, 2));
    });
    return locked.acquired === true;
  } catch {
    return false;
  }
}

function foregroundRevisionOf(state) {
  return Number.isSafeInteger(state.foregroundRevision) && state.foregroundRevision >= 0 ? state.foregroundRevision : 0;
}

function backgroundSequenceOf(state) {
  return Number.isSafeInteger(state.backgroundSequence) && state.backgroundSequence >= 0 ? state.backgroundSequence : 0;
}

function completedBackgroundSequenceOf(state) {
  return Number.isSafeInteger(state.completedBackgroundSequence) && state.completedBackgroundSequence >= 0 ? state.completedBackgroundSequence : 0;
}

const FOREGROUND_REVISION_FIELDS = new Set(['lastTestEditAt', 'lastRedAt', 'lastGreenAt']);

function backgroundEntry(entry) {
  if (typeof entry === 'string') return { command: entry, testRevision: null, foregroundRevision: -1, sequence: null, outputPath: null };
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.command !== 'string') return null;
  return {
    command: entry.command,
    testRevision: isStamp(entry.testRevision) ? entry.testRevision : null,
    foregroundRevision: Number.isSafeInteger(entry.foregroundRevision) ? entry.foregroundRevision : -1,
    sequence: Number.isSafeInteger(entry.sequence) && entry.sequence > 0 ? entry.sequence : null,
    outputPath: typeof entry.outputPath === 'string' && entry.outputPath.trim() ? entry.outputPath.trim() : null,
  };
}

function backgroundEntryIsFresh(entry, state) {
  const currentTestRevision = isStamp(state.lastTestEditAt) ? state.lastTestEditAt : null;
  if (entry.testRevision !== currentTestRevision || entry.foregroundRevision !== foregroundRevisionOf(state)) return false;
  // A completion is superseded once a later background run has completed; retrieval order must not win.
  return entry.sequence === null || entry.sequence > completedBackgroundSequenceOf(state);
}

function markBackgroundCompleted(state, entry) {
  if (entry.sequence !== null) state.completedBackgroundSequence = Math.max(completedBackgroundSequenceOf(state), entry.sequence);
}

function stampTddFields(state, fields) {
  const floor = Math.max(0, ...TDD_FIELDS.map((key) => (isStamp(state[key]) ? state[key] : 0)));
  const stamp = Math.max(Date.now(), floor + 1);
  for (const key of fields) state[key] = stamp;
}

/** Applies a terminal TaskOutput result for a mapped background test in one locked transaction. */
export function tddFieldsOfTaskOutput(path, taskId, { failed }) {
  if (!taskId) return [];
  try {
    let applied = [];
    const locked = withStateFileLockSync(path, () => {
      const state = readTddState(path);
      const tests = state[BACKGROUND_TESTS_FIELD];
      if (!tests || typeof tests !== 'object' || Array.isArray(tests) || !(taskId in tests)) return;
      const entry = backgroundEntry(tests[taskId]);
      if (!entry) return;
      const fresh = backgroundEntryIsFresh(entry, state);
      const fields = fresh ? tddFieldsOfBash(entry.command, { failed }) : [];
      if (fresh) markBackgroundCompleted(state, entry);
      const rest = { ...tests };
      delete rest[taskId];
      if (Object.keys(rest).length === 0) delete state[BACKGROUND_TESTS_FIELD];
      else state[BACKGROUND_TESTS_FIELD] = rest;
      if (fields.length > 0) stampTddFields(state, fields);
      atomicWriteFileSync(path, JSON.stringify(state, null, 2));
      applied = fields;
    });
    return locked.acquired && applied ? applied : [];
  } catch {
    return [];
  }
}

/** Applies a Read of a tracked background output file in one locked transaction. */
export function tddFieldsOfBackgroundRead(path, filePath, { failed, cwd = process.cwd(), goPackageSuccess = false, goPackageCount = 0, cargoResultSuccess = false, cargoResultCount = 0, completedTasks = null }) {
  if (!filePath) return [];
  try {
    let applied = [];
    const locked = withStateFileLockSync(path, () => {
      const state = readTddState(path);
      const tests = state[BACKGROUND_TESTS_FIELD];
      if (!tests || typeof tests !== 'object' || Array.isArray(tests)) return;
      const absoluteRead = resolve(cwd, filePath);
      const readBase = basename(filePath);
      let matchedId = null;
      let matchedEntry = null;
      for (const [taskId, raw] of Object.entries(tests)) {
        const entry = backgroundEntry(raw);
        if (!entry) continue;
        const byPath = entry.outputPath !== null && resolve(cwd, entry.outputPath) === absoluteRead;
        const byName = readBase === `${taskId}.output` || readBase === `${taskId}.out`;
        if (!byPath && !byName) continue;
        matchedId = taskId;
        matchedEntry = entry;
        break;
      }
      if (!matchedId || !matchedEntry) return;
      const fresh = backgroundEntryIsFresh(matchedEntry, state);
      // A multi-package `go test ./...` prints one `ok` per package before the invocation ends; keep the mapping
      // until a completed task notification or every expected package summary establishes invocation completion.
      if (fresh && goPackageSuccess && !failed && isGoMultiPackageTestCommand(matchedEntry.command)) {
        const notified = completedTasks instanceof Set && completedTasks.has(matchedId);
        const expected = expectedGoPackageCount(matchedEntry.command, cwd);
        const got = Number.isSafeInteger(goPackageCount) && goPackageCount > 0 ? goPackageCount : 0;
        if (!notified && got < (expected > 0 ? expected : 2)) return;
      }
      if (fresh && cargoResultSuccess && !failed) {
        const notified = completedTasks instanceof Set && completedTasks.has(matchedId);
        if (!notified) {
          const expected = expectedCargoSummaryCount(matchedEntry.command, cwd);
          const got = Number.isSafeInteger(cargoResultCount) && cargoResultCount > 0 ? cargoResultCount : 0;
          if (got < (expected > 0 ? expected : 2)) return;
        }
      }
      const fields = fresh ? tddFieldsOfBash(matchedEntry.command, { failed }) : [];
      if (fresh) markBackgroundCompleted(state, matchedEntry);
      const rest = { ...tests };
      delete rest[matchedId];
      if (Object.keys(rest).length === 0) delete state[BACKGROUND_TESTS_FIELD];
      else state[BACKGROUND_TESTS_FIELD] = rest;
      if (fields.length > 0) stampTddFields(state, fields);
      atomicWriteFileSync(path, JSON.stringify(state, null, 2));
      applied = fields;
    });
    return locked.acquired && applied ? applied : [];
  } catch {
    return [];
  }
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
      stampTddFields(state, fields);
      if (fields.some((key) => FOREGROUND_REVISION_FIELDS.has(key))) {
        state.foregroundRevision = foregroundRevisionOf(state) + 1;
      }
      atomicWriteFileSync(path, JSON.stringify(state, null, 2));
    });
    return locked.acquired === true;
  } catch {
    return false;
  }
}

/** The rule that the model check (tdd-model-guard.mjs) applies, the text of instructions.md by default. */
export const DEFAULT_TDD_INSTRUCTIONS = [
  '1. A source change must follow a red run of the failing test for this change: DENY when the test state says no red test run came after the last test edit.',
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
