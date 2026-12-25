// Bash guard for the agent roles that must not change files (OMC_ROLE_BASH_GUARD, read by pre-tool-enforcer.mjs).
//
// A role maps to a profile: 'readonly' lets a command through only when every simple command of it is on the read-only list
// with options that do not write or run anything, and 'verify' refuses the commands that write, move, delete or change
// permissions (and the writes outside /tmp, .omc and /dev/null) but lets the test runners and scripts run. The profile
// 'verify' is weaker than 'readonly' by design; the limits are listed in docs/HOOKS.md.
//
// Exports: evaluateRoleBash(command, profile) and evaluateRoleToolCall(profile, toolName, toolInput) -> { ok, reason };
// roleGuardsTool(profile, toolName); roleBashGuardMode(env), roleBashGuardRoles(env) -> Map<agentType, profile>; roleBashAllowedSummary(profile, omitted);
// parseRoleBashRoles(text); ROLE_BASH_GUARD_MODES, ROLE_BASH_GUARD_PROFILES, DEFAULT_ROLE_BASH_GUARD_ROLES.

import process from 'node:process';
import { splitSimpleCommands } from './bash-segments.mjs';
import { parseGetopt, perlInPlaceFiles, sedInPlaceFiles, unwrapCommand } from './bash-write-targets.mjs';
import { longOption } from './shell-wrappers.mjs';
import { SANDBOX_TOOL_PATTERN, sandboxRuns } from './sandbox-guard.mjs';

export const ROLE_BASH_GUARD_MODES = ['off', 'shadow', 'deny'];
export const ROLE_BASH_GUARD_PROFILES = ['readonly', 'verify'];
export const DEFAULT_ROLE_BASH_GUARD_ROLES = [
  ...['analyst', 'architect', 'code-reviewer', 'critic', 'document-specialist', 'explore', 'security-reviewer'].map((r) => `oh-my-claudecode:${r}=readonly`),
  ...['verifier', 'scientist'].map((r) => `oh-my-claudecode:${r}=verify`),
].join(',');

// The debug tool (src/tools/debug): the read-only profile lets through only the actions that read the session. launch and continue run
// the program, evaluate runs an expression in it, and the breakpoint and terminate actions change the session.
const DEBUG_TOOL = /(^|__)debug$/;
const DEBUG_READONLY_ACTIONS = new Set(['sessions', 'threads', 'stack_trace', 'scopes', 'variables', 'output']);

const MAX_DEPTH = 3; // nested bash -c, sh -c, zsh -c and eval texts the verify profile reads; deeper refuses

const refuse = (reason) => ({ ok: false, reason });
const ALLOW = Object.freeze({ ok: true, reason: null });

// The read-only commands. A rule: shorts (letters that are forbidden in any short option word, clustered or not), longs (forbidden long
// options, also as a unique prefix), words (forbidden words, compared whole: find's options with one dash), operands (the most
// operands the command takes).
const READONLY_COMMANDS = new Map([
  ['grep', {}], ['egrep', {}], ['fgrep', {}],
  ['rg', { longs: ['--pre', '--pre-glob', '--hostname-bin'] }],
  ['ls', {}], ['pwd', {}], ['wc', {}], ['du', {}],
  ['file', { shorts: 'C', longs: ['--compile'] }],
  ['stat', {}],
  ['tree', { shorts: 'o', longs: ['--output'] }],
  ['cat', {}], ['head', {}], ['tail', {}],
  ['find', { words: ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'] }],
  ['sort', { shorts: 'o', longs: ['--output', '--compress-program'] }],
  ['uniq', { operands: 1 }],
  ['cut', {}], ['jq', {}], ['cd', {}], ['echo', {}], ['test', {}], ['[', {}], ['true', {}],
  ['basename', {}], ['dirname', {}], ['realpath', {}], ['which', {}],
  ['date', { shorts: 's', longs: ['--set'] }],
  ['git', {}], // the subcommand and its options are read by gitArgv
]);

// The commands that xargs may run: xargs appends the words of its input, so only commands that write and run nothing are listed.
const XARGS_COMMANDS = new Map(
  ['grep', 'egrep', 'fgrep', 'wc', 'ls', 'cat', 'head', 'tail', 'stat', 'du', 'cut', 'basename', 'dirname', 'realpath'].map((n) => [n, READONLY_COMMANDS.get(n)]),
);

const GIT_READONLY_SUBCOMMANDS = new Set(['status', 'log', 'show', 'diff', 'blame', 'rev-parse', 'ls-files', 'grep', 'describe', 'cat-file', 'merge-base', 'shortlog']);
const GIT_GLOBAL_FORBIDDEN_LONGS = ['--config-env', '--exec-path', '--git-dir', '--work-tree'];
const GIT_SUB_FORBIDDEN_LONGS = ['--output', '--ext-diff', '--textconv', '--no-index', '--open-files-in-pager'];

// The read-only redirections: the descriptor duplication 2>&1 and the sinks to /dev/null.
const READONLY_REDIRECTS = [
  { operator: '>&', fd: '2', target: '1' },
  { operator: '>', fd: '2', target: '/dev/null' },
  { operator: '>', fd: null, target: '/dev/null' },
  { operator: '>', fd: '1', target: '/dev/null' },
  { operator: '&>', fd: null, target: '/dev/null' },
];

// The read-only sentence without the commands in omitted (those that OMC_BASH_INTERCEPT refuses): the refusal must not name them as allowed.
const readonlyAllowedSummary = (omitted) => `read-only commands (${[...READONLY_COMMANDS.keys()].filter((name) => !omitted.has(name)).join(', ')}), xargs with those commands, omc state read/list-active/get-status, git ${[...GIT_READONLY_SUBCOMMANDS].join(', ')}`;
export const VERIFY_ALLOWED_SUMMARY = 'tests, builds and scripts; file writes only to /tmp/, .omc/ and /dev/null';

const commandName = (word) => word.split(/[\\/]/).pop().toLowerCase();

// The command word as the shell runs it: a bare name, or a path under /bin or /usr/bin (a file with the same name elsewhere is not the command).
const commandPathAllowed = (raw) => !raw.includes('/') || /^\/(?:usr\/)?bin\/[^/]+$/.test(raw);

// Options of one command, read as getopt reads them: a forbidden letter anywhere in a cluster or glued to a value counts.
/** The most words one brace expansion may make: a longer one is refused, since the expansion runs before the command is read. */
const MAX_BRACE_WORDS = 256;
// The brace characters the shell does not expand are masked before a command is read: those in quotes, the one after a backslash, and the
// `{` of ${...}. A masked character is a control character, which no command text holds (evaluateRoleBash refuses one), and restoreBraces
// gives every word its character back, so the rules read the text as written.
const MASKS = { '{': '\u0001', '}': '\u0002', ',': '\u0003', '.': '\u0004' };
const UNMASKS = { '\u0001': '{', '\u0002': '}', '\u0003': ',', '\u0004': '.' };
const MASK_CHARS = /[\u0001-\u0004]/;
const maskChar = (c) => MASKS[c] ?? c;
const restoreBraces = (text) => (typeof text === 'string' ? text.replace(/[\u0001-\u0004]/g, (c) => UNMASKS[c]) : text);

/** The command text with the brace characters the shell does not expand masked (see MASKS). */
function maskBraces(command) {
  let out = '';
  let quote = null; // "'" in single quotes, '"' in double quotes, "$'" in ANSI-C quotes
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const next = command[i + 1] ?? '';
    if (c === '\\' && quote !== "'") {
      out += c + maskChar(next);
      i++;
    } else if (quote !== null) {
      if (c === quote.slice(-1)) quote = null;
      out += maskChar(c);
    } else if (c === '$' && next === "'") {
      quote = "$'";
      out += c + next;
      i++;
    } else if (c === '$' && next === '{') {
      out += c + maskChar(next);
      i++;
    } else {
      if (c === "'" || c === '"') quote = c;
      out += c;
    }
  }
  return out;
}

/** A sequence brace content: `1..3`, `a..e`, `1..9..2`. A mix of a letter and a number, and any other text, is not one: the shell keeps those braces. */
const SEQUENCE_TEXT = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/;
const LETTER = /^[A-Za-z]$/;

/** The parts of a sequence brace content, or null when the shell does not expand it (`{1..}`, `{a..5}`, `{..}`). */
function sequenceParts(content) {
  const m = SEQUENCE_TEXT.exec(content);
  if (m === null || LETTER.test(m[1]) !== LETTER.test(m[2])) return null;
  return { from: m[1], to: m[2], step: m[3] === undefined ? 1 : Math.abs(Number(m[3])) };
}

/**
 * The words a sequence makes, as the shell makes them; null when it is too large or reads in a way this guard does not follow (a zero step,
 * a signed number with leading zeros, a number beyond the safe integers).
 */
function sequenceWords({ from, to, step }) {
  const letters = LETTER.test(from);
  const padded = !letters && (/^-?0\d/.test(from) || /^-?0\d/.test(to));
  if (step === 0 || (padded && (from.startsWith('-') || to.startsWith('-')))) return null;
  const a = letters ? from.charCodeAt(0) : Number(from);
  const b = letters ? to.charCodeAt(0) : Number(to);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
  if (Math.floor(Math.abs(b - a) / step) + 1 > MAX_BRACE_WORDS) return null;
  const by = a <= b ? step : -step;
  const width = padded ? Math.max(from.length, to.length) : 0;
  const words = [];
  for (let n = a; a <= b ? n <= b : n >= b; n += by) {
    words.push(letters ? String.fromCharCode(n) : String(n).padStart(width, '0'));
  }
  return words;
}

/**
 * The first brace group of a word that the shell expands: a `{...}` whose content has a comma at depth one (a list, sequence null) or is a
 * sequence. Its start, end, commas and sequence parts; null when there is none. One pass with a stack of open braces, so a word of unclosed
 * braces costs linear time.
 */
function braceGroup(word) {
  const open = [];
  let first = null;
  for (let i = 0; i < word.length; i++) {
    const char = word[i];
    if (char === '{') open.push({ start: i, commas: [] });
    else if (char === ',') open.at(-1)?.commas.push(i);
    else if (char === '}' && open.length > 0) {
      const group = open.pop();
      const sequence = group.commas.length === 0 ? sequenceParts(word.slice(group.start + 1, i)) : null;
      if ((group.commas.length > 0 || sequence !== null) && (first === null || group.start < first.start)) {
        first = { start: group.start, end: i, commas: group.commas, sequence };
      }
    }
  }
  return first;
}

// The words the shell makes of one word by brace expansion (`{-delete,-print}` is two words, `x{1..2}` is two; `{}`, `{1..}` and quoted braces
// stay one word). A group inside an alternative is expanded with it. null when it makes more than MAX_BRACE_WORDS words or a sequence this guard
// does not read.
function braceWords(word) {
  const group = braceGroup(word);
  if (group === null) return [word];
  let alternatives;
  if (group.sequence !== null) alternatives = sequenceWords(group.sequence);
  else {
    const bounds = [group.start, ...group.commas, group.end];
    alternatives = bounds.slice(0, -1).map((from, k) => word.slice(from + 1, bounds[k + 1]));
  }
  if (alternatives === null) return null;
  const words = [];
  for (const alternative of alternatives) {
    const expanded = braceWords(word.slice(0, group.start) + alternative + word.slice(group.end + 1));
    if (expanded === null) return null;
    words.push(...expanded);
    if (words.length > MAX_BRACE_WORDS) return null;
  }
  return words;
}

function optionsAllowed(rule, args) {
  if (rule.words && args.some((a) => rule.words.includes(a))) return refuse(`forbidden option ${args.find((a) => rule.words.includes(a))}`);
  const { shorts, longs, operands } = parseGetopt(args);
  const letter = shorts.find((c) => rule.shorts?.includes(c));
  if (letter !== undefined) return refuse(`forbidden option -${letter}`);
  const long = longs.find((l) => longOption(rule.longs ?? [], l) !== undefined);
  if (long !== undefined) return refuse(`forbidden option ${long}`);
  if (rule.operands !== undefined && operands.length > rule.operands) return refuse('too many operands');
  return ALLOW;
}

// A directory that git -C may enter: the current one or a relative path that stays under it. The shell expands a brace, a glob or a
// leading ~ before git reads the value (`-C{/etc,.}` becomes `-C/etc -C.`), so those are refused too, and so are $ and backtick.
const gitDirAllowed = (dir) => dir === '.' || (dir !== '' && !dir.startsWith('/') && !dir.startsWith('~') && !/[$`{}*?[\]]/.test(dir) && !/(^|\/)\.\.(\/|$)/.test(dir));

function gitArgv(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-C') {
      if (args[i + 1] === undefined || !gitDirAllowed(args[i + 1])) return refuse('git -C outside the working directory');
      i += 2;
      continue;
    }
    if (a.startsWith('-C')) {
      if (!gitDirAllowed(a.slice(2))) return refuse('git -C outside the working directory');
      i++;
      continue;
    }
    if (a.startsWith('-c')) return refuse('git -c sets configuration for the command');
    const name = a.split('=')[0];
    if (name.startsWith('--') && longOption(GIT_GLOBAL_FORBIDDEN_LONGS, name) !== undefined) return refuse(`git ${name}`);
    i++;
  }
  const sub = args[i];
  if (sub === undefined) return refuse('git without a subcommand');
  if (!GIT_READONLY_SUBCOMMANDS.has(sub)) return refuse(`git ${sub} is not read-only`);
  const { shorts, longs } = parseGetopt(args.slice(i + 1));
  if (shorts.includes('O')) return refuse(`git ${sub} -O`);
  const long = longs.find((l) => longOption(GIT_SUB_FORBIDDEN_LONGS, l) !== undefined);
  if (long !== undefined) return refuse(`git ${sub} ${long}`);
  return ALLOW;
}

// omc state read, list-active and get-status (the CLI of this plugin, as an executable name or as node with its script).
function omcStateCommand(words) {
  let k = 0;
  if (words[0] === 'node' || words[0] === 'nodejs') {
    if (!/(^|[/\\])oh-my-claudecode\.js$/.test(words[1] ?? '')) return false;
    k = 2;
  } else if (!['omc', 'oh-my-claudecode', 'oh-my-claudecode.js', 'gjc'].includes(words[0])) {
    return false;
  } else {
    k = 1;
  }
  return words[k] === 'state' && ['read', 'list-active', 'get-status'].includes(words[k + 1]);
}

// xargs [-0] [-r] [-n N] [-P N] COMMAND ...: the options that feed the command from the input only; -I, -i and --replace are refused.
function xargsArgv(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-0' || a === '-r') { i++; continue; }
    if (a === '-n' || a === '-P') {
      if (!/^\d+$/.test(args[i + 1] ?? '')) return refuse(`xargs ${a} needs a number`);
      i += 2;
      continue;
    }
    if (/^-[nP]\d+$/.test(a)) { i++; continue; }
    return refuse(`xargs option ${a}`);
  }
  if (i >= args.length) return refuse('xargs without a command');
  return readonlyArgv(args.slice(i), XARGS_COMMANDS, false);
}

// One simple command (its words, without redirections and assignments) against the command table.
function readonlyArgv(words, table, top) {
  if (words.length === 0) return refuse('no command');
  if (top && commandName(words[0]) === 'xargs') return xargsArgv(words.slice(1));
  if (top && omcStateCommand(words)) return ALLOW;
  const unwrapped = unwrapCommand(words);
  if (!unwrapped) return refuse(`${words[0]} runs nothing`);
  if (unwrapped.xargs) return refuse('xargs behind a wrapper');
  const rule = table.get(unwrapped.name);
  if (rule === undefined) return refuse(`${unwrapped.name} is not read-only`);
  const raw = words[words.length - 1 - unwrapped.args.length];
  if (!commandPathAllowed(raw)) return refuse(`${raw} is not a command of the system path`);
  if (unwrapped.name === 'git') return gitArgv(unwrapped.args);
  return optionsAllowed(rule, unwrapped.args);
}

const BRACE_REFUSAL = 'brace expansion this guard does not read, or too large';

/** The segment with its words brace-expanded and its masked characters restored; null when a brace expansion is refused. */
function expandSegment(segment) {
  const words = [];
  for (const word of segment.words) {
    const expanded = braceWords(word);
    if (expanded === null) return null;
    for (const w of expanded) words.push(restoreBraces(w));
  }
  return { ...segment, words, redirects: segment.redirects.map((r) => ({ ...r, target: restoreBraces(r.target) })) };
}

function readonlySegment(raw) {
  const segment = expandSegment(raw);
  if (segment === null) return refuse(BRACE_REFUSAL);
  if (segment.operatorBefore === '&') return refuse('background job (&)');
  if (segment.assignments.length > 0) return refuse('assignment before the command');
  for (const r of segment.redirects) {
    if (!READONLY_REDIRECTS.some((a) => a.operator === r.operator && a.fd === r.fd && a.target === r.target)) {
      return refuse(`redirection ${r.operator}${r.target}`);
    }
  }
  return readonlyArgv(segment.words, READONLY_COMMANDS, true);
}

function evaluateReadonly(command) {
  const split = splitSimpleCommands(maskBraces(command));
  if (!split.ok) return refuse(split.reason);
  for (const segment of split.segments) {
    const verdict = readonlySegment(segment);
    if (!verdict.ok) return verdict;
  }
  return ALLOW;
}

// The verify profile: the commands that write, move, delete or change permissions are refused, and so are the redirections that
// write outside /tmp, .omc and /dev/null. A wrapper is unwrapped first, and the text of a shell -c or of eval is read again the same way.
const VERIFY_DENIED_COMMANDS = new Set(['rm', 'mv', 'cp', 'dd', 'truncate', 'chmod', 'chown', 'ln']);
const SHELL_NAMES = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'ash', 'mksh', 'rbash', 'yash']);
const HEREDOC_INTERPRETERS = new Set(['python', 'python3', 'node']); // the only commands that may read a here-document: their input is code, as their -c is
const WRITE_OPERATORS = new Set(['>', '>>', '>|', '&>', '&>>', '<>']);
const WRITABLE_PREFIXES = ['/tmp/', '.omc/'];

// A redirection or a tee operand that may write: /dev/null, or a path under one of the writable prefixes with no expansion and no '..'.
function writeTargetAllowed(target) {
  if (target === '/dev/null') return true;
  const prefix = WRITABLE_PREFIXES.find((p) => target.startsWith(p));
  if (prefix === undefined) return false;
  const rest = target.slice(prefix.length);
  return rest !== '' && !/[$`]/.test(rest) && !/(^|\/)\.\.(\/|$)/.test(rest);
}

function verifyRedirect(r) {
  if (WRITE_OPERATORS.has(r.operator)) return writeTargetAllowed(r.target) ? ALLOW : refuse(`write to ${r.target}`);
  if (r.operator === '>&' && !/^(\d+|-)$/.test(r.target) && !writeTargetAllowed(r.target)) return refuse(`write to ${r.target}`);
  return ALLOW;
}

// The text of a shell -c (any option cluster with c; the next word is the text), or undefined when the shell runs a file or nothing.
function shellText(args) {
  const i = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
  return i === -1 ? undefined : (args[i + 1] ?? '');
}

function verifySegment(raw, depth) {
  const segment = expandSegment(raw);
  if (segment === null) return refuse(BRACE_REFUSAL);
  for (const r of segment.redirects) {
    const verdict = verifyRedirect(r);
    if (!verdict.ok) return verdict;
  }
  if (segment.words.length === 0) return ALLOW;
  const unwrapped = unwrapCommand(segment.words);
  if (!unwrapped) return ALLOW;
  const { name, args } = unwrapped;
  if (segment.redirects.some((r) => r.operator === '<<' || r.operator === '<<-') && !HEREDOC_INTERPRETERS.has(name)) {
    return refuse(`${name} reads a here-document`);
  }
  if (name === 'eval') return evaluateVerify(args.join(' '), depth + 1);
  if (SHELL_NAMES.has(name)) {
    const text = shellText(args);
    if (text !== undefined) return evaluateVerify(text, depth + 1);
    // a shell with no script file reads its script from the input, which the guard does not read
    return parseGetopt(args).operands.length > 0 ? ALLOW : refuse(`${name} reads its script from its input`);
  }
  if (VERIFY_DENIED_COMMANDS.has(name)) return refuse(`${name} changes files`);
  if (name === 'tee') {
    const target = parseGetopt(args).operands.find((o) => !writeTargetAllowed(o));
    return target === undefined ? ALLOW : refuse(`tee to ${target}`);
  }
  if (name === 'sed' && sedInPlaceFiles(args).length > 0) return refuse('sed -i changes files');
  if (name === 'perl' && perlInPlaceFiles(args).length > 0) return refuse('perl -i changes files');
  if (name === 'find') return optionsAllowed(READONLY_COMMANDS.get('find'), args);
  if (name === 'git') return gitArgv(args);
  return ALLOW;
}

function evaluateVerify(command, depth) {
  if (depth > MAX_DEPTH) return refuse('shell text nested deeper than 3 levels');
  const split = splitSimpleCommands(maskBraces(command), { heredocStdin: true });
  if (!split.ok) return refuse(split.reason);
  for (const segment of split.segments) {
    const verdict = verifySegment(segment, depth);
    if (!verdict.ok) return verdict;
  }
  return ALLOW;
}

// The verdict on a command text under a profile: { ok: true } or { ok: false, reason }.
export function evaluateRoleBash(command, profile) {
  if (MASK_CHARS.test(command)) return refuse('control character in the command text');
  if (profile === 'readonly') return evaluateReadonly(command);
  if (profile === 'verify') return evaluateVerify(command, 0);
  return refuse(`unknown profile ${profile}`);
}

// OMC_ROLE_BASH_GUARD_ROLES: "agentType=profile,..."; entries with another profile name are skipped.
export function parseRoleBashRoles(text) {
  const roles = new Map();
  for (const entry of String(text ?? '').split(',')) {
    const [name, profile] = entry.split('=').map((part) => part.trim());
    if (name && ROLE_BASH_GUARD_PROFILES.includes(profile)) roles.set(name, profile);
  }
  return roles;
}

// OMC_ROLE_BASH_GUARD: off (default; any other value too), shadow (rows only), deny (refuses).
export function roleBashGuardMode(env = process.env) {
  const value = String(env.OMC_ROLE_BASH_GUARD ?? '').trim();
  return ROLE_BASH_GUARD_MODES.includes(value) ? value : 'off';
}

// The role map in force: OMC_ROLE_BASH_GUARD_ROLES when it is set, else the default map.
export function roleBashGuardRoles(env = process.env) {
  const text = String(env.OMC_ROLE_BASH_GUARD_ROLES ?? '').trim();
  return parseRoleBashRoles(text === '' ? DEFAULT_ROLE_BASH_GUARD_ROLES : text);
}

// The binary tools that change the Ghidra project or run code: the read-only profile refuses them, whatever their arguments.
const BINARY_WRITE_TOOL = /(^|__)binary_(edit|script)$/;
// The LSP tools that write source files: lsp_replace_symbol always, lsp_rename only with apply true.
const LSP_REPLACE_TOOL = /(^|__)lsp_replace_symbol$/;
const LSP_RENAME_TOOL = /(^|__)lsp_rename$/;
// The oc_path tool writes the file on set unless dryRun is true (a missing dryRun writes).
const OC_PATH_TOOL = /(^|__)oc_path$/;
// The offload_task tool writes its target when the task is generate. The guard does not know the kind of the task, so the read-only
// profile refuses every call that names a target (a summary or a digest takes no target).
const OFFLOAD_TOOL = /(^|__)offload_task$/;

// Whether a profile judges a tool at all: Bash, Monitor and PowerShell always; the read-only profile also the file writers and the debug tool it refuses.
export function roleGuardsTool(profile, toolName) {
  if (toolName === 'Bash' || toolName === 'Monitor' || toolName === 'PowerShell' || SANDBOX_TOOL_PATTERN.test(toolName)) return true;
  return profile === 'readonly' && (
    toolName === 'NotebookEdit' || toolName === 'MultiEdit' || /(^|__)ast_grep_replace$/.test(toolName)
    || BINARY_WRITE_TOOL.test(toolName) || LSP_REPLACE_TOOL.test(toolName) || LSP_RENAME_TOOL.test(toolName)
    || OC_PATH_TOOL.test(toolName) || DEBUG_TOOL.test(toolName) || OFFLOAD_TOOL.test(toolName)
  );
}

// The verdict on one tool call of a role: { ok, reason }. Bash and Monitor run the command text under the profile. PowerShell is refused
// in both profiles, because its text is not read. The read-only profile refuses the file writers, ast_grep_replace unless dryRun is true,
// the binary tools that change the project or run code (binary_edit, binary_script), lsp_replace_symbol, lsp_rename with apply true,
// oc_path set unless dryRun is true, the debug actions that are not inspection, and offload_task with a target (generate writes
// the target).
export function evaluateRoleToolCall(profile, toolName, toolInput) {
  if (toolName === 'Bash' || toolName === 'Monitor') {
    return evaluateRoleBash(typeof toolInput?.command === 'string' ? toolInput.command : '', profile);
  }
  if (SANDBOX_TOOL_PATTERN.test(toolName)) {
    // The bash runs of a sandbox call are read under the profile. A python or node run is refused: the profile cannot read a program
    // in those languages, and the sandbox guard checks only its imports.
    for (const run of sandboxRuns(toolName, toolInput)) {
      if (run.language !== 'bash') return refuse(`${toolName} runs ${run.language || 'code'}, which the role guard does not read`);
      const verdict = evaluateRoleBash(run.code, profile);
      if (!verdict.ok) return verdict;
    }
    return ALLOW;
  }
  if (toolName === 'PowerShell') return refuse('PowerShell commands are not read by the role guard');
  if (profile === 'readonly' && (toolName === 'NotebookEdit' || toolName === 'MultiEdit')) return refuse(`${toolName} writes files`);
  if (profile === 'readonly' && DEBUG_TOOL.test(toolName) && !DEBUG_READONLY_ACTIONS.has(toolInput?.action)) {
    return refuse(`debug action ${String(toolInput?.action)} is refused for the read-only profile; allowed: ${[...DEBUG_READONLY_ACTIONS].join(', ')}`);
  }
  if (profile === 'readonly' && /(^|__)ast_grep_replace$/.test(toolName) && toolInput?.dryRun === false) {
    return refuse('ast_grep_replace with dryRun false writes files');
  }
  if (profile === 'readonly' && BINARY_WRITE_TOOL.test(toolName)) return refuse(`${toolName} changes the binary project or runs code`);
  if (profile === 'readonly' && LSP_REPLACE_TOOL.test(toolName)) return refuse(`${toolName} writes source files`);
  if (profile === 'readonly' && LSP_RENAME_TOOL.test(toolName) && toolInput?.apply === true) {
    return refuse(`${toolName} with apply true writes source files`);
  }
  if (profile === 'readonly' && OC_PATH_TOOL.test(toolName) && toolInput?.action === 'set' && toolInput?.dryRun !== true) {
    return refuse(`${toolName} set writes the file unless dryRun is true`);
  }
  if (profile === 'readonly' && OFFLOAD_TOOL.test(toolName) && toolInput?.target !== undefined && toolInput?.target !== null && toolInput?.target !== '') {
    return refuse(`${toolName} with a target writes a file (generate)`);
  }
  return ALLOW;
}

// The sentence that names what the profile allows, in a refusal. omitted: the command names left out of the read-only list.
export const roleBashAllowedSummary = (profile, omitted = new Set()) => (profile === 'readonly' ? readonlyAllowedSummary(omitted) : VERIFY_ALLOWED_SUMMARY);
