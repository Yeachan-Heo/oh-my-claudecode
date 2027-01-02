// Bash guard for the agent roles that must not change files (OMC_ROLE_BASH_GUARD, read by pre-tool-enforcer.mjs).
//
// A role maps to a profile: 'readonly' lets a command through only when every simple command of it is on the read-only list
// with options that do not write or run anything, and 'verify' refuses the commands that write, move, delete or change
// permissions (and the writes outside /tmp, .omc and /dev/null) but lets the test runners and scripts run. The profile
// 'verify' is weaker than 'readonly' by design; the limits are listed in docs/HOOKS.md.
//
// Exports: evaluateRoleBash(command, profile, options) and evaluateRoleToolCall(profile, toolName, toolInput, options) -> { ok, reason };
// options: { cwd } is the hook working directory; { teamApi: true } lets a team worker run the `omc team api` verbs a worker is told to call; { ownWorkerDir } lets it Edit files under its own worker directory;
// roleGuardsTool(profile, toolName); roleBashGuardMode(env), roleBashGuardRoles(env) -> Map<agentType, profile>; roleBashAllowedSummary(profile, omitted);
// parseRoleBashRoles(text); ROLE_BASH_GUARD_MODES, ROLE_BASH_GUARD_PROFILES, DEFAULT_ROLE_BASH_GUARD_ROLES.

import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { splitSimpleCommands } from './bash-segments.mjs';
import { teamApiCommandHead } from './team-api-text-command.mjs';
import { parseGetopt, perlInPlaceFiles, sedInPlaceFiles, shellCommandText, unwrapCommand } from './bash-write-targets.mjs';
import { longOption } from './shell-wrappers.mjs';
import { SANDBOX_TOOL_PATTERN, sandboxRuns } from './sandbox-guard.mjs';

export const ROLE_BASH_GUARD_MODES = ['off', 'shadow', 'deny'];
export const ROLE_BASH_GUARD_PROFILES = ['readonly', 'verify'];
// The deprecated role aliases of the delegation routing (DEPRECATED_ROLE_ALIASES in src/features/delegation-routing/types.ts). The hook
// cannot import that TypeScript module, so the map is copied here; tests/scripts/role-bash-guard-alias.test.ts keeps the two in step.
export const DELEGATION_ROLE_ALIASES = Object.freeze({
  researcher: 'document-specialist',
  'tdd-guide': 'test-engineer',
  'api-reviewer': 'code-reviewer',
  'performance-reviewer': 'code-reviewer',
  'dependency-expert': 'document-specialist',
  'quality-strategist': 'code-reviewer',
  vision: 'document-specialist',
  'quality-reviewer': 'code-reviewer',
  'deep-executor': 'executor',
  'build-fixer': 'debugger',
  'harsh-critic': 'critic',
  reviewer: 'code-reviewer',
});

// The canonical name of a role, as normalizeDelegationRole reads it. The guard's profile map is keyed by canonical names.
export function canonicalTeamRole(role) {
  return Object.prototype.hasOwnProperty.call(DELEGATION_ROLE_ALIASES, role) ? DELEGATION_ROLE_ALIASES[role] : role;
}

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
  ['gh', {}], // the subcommand is read by ghArgv
]);

// The commands that xargs may run: xargs appends the words of its input, so only commands that write and run nothing are listed.
const XARGS_COMMANDS = new Map(
  ['grep', 'egrep', 'fgrep', 'wc', 'ls', 'cat', 'head', 'tail', 'stat', 'du', 'cut', 'basename', 'dirname', 'realpath'].map((n) => [n, READONLY_COMMANDS.get(n)]),
);

const GIT_READONLY_SUBCOMMANDS = new Set(['status', 'log', 'show', 'diff', 'blame', 'rev-parse', 'ls-files', 'grep', 'describe', 'cat-file', 'merge-base', 'shortlog']);
// The global options that name a config, an exec path or a git directory: refused in both forms, as on 17346eb94b.
const GIT_GLOBAL_FORBIDDEN_LONGS = ['--config-env', '--exec-path', '--git-dir', '--work-tree'];
// The global options that take their value in the next word: that word would be read as the subcommand, so only the = form is allowed.
const GIT_GLOBAL_SEPARATE_VALUE_LONGS = ['--namespace', '--super-prefix', '--attr-source'];
const GIT_SUB_FORBIDDEN_LONGS = ['--output', '--ext-diff', '--textconv', '--no-index', '--open-files-in-pager'];

// The read-only redirections: the descriptor duplication 2>&1 and the sinks to /dev/null.
const READONLY_REDIRECTS = [
  { operator: '>&', fd: '2', target: '1' },
  { operator: '>', fd: '2', target: '/dev/null' },
  { operator: '>', fd: null, target: '/dev/null' },
  { operator: '>', fd: '1', target: '/dev/null' },
  { operator: '&>', fd: null, target: '/dev/null' },
];

// A write to a file under /tmp/ with '>', '>>' or '>|': the scratch directory of a reviewer. No expansion, glob or '..' in the path.
// The directory must resolve (symlinks followed) to a place under /tmp and outside the project: the hook working directory and the process directory, and the
// repository root above it. The file must be a plain file with one link, or not exist yet.
// This is checked when the guard judges the command, not when the shell opens the file.
const under = (dir, root) => dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);
// The real directories a /tmp redirect must not write into: the hook's working directory (cwd, from the hook input) and the process
// directory, each with the first directory above it that has a .git entry. A directory that does not resolve throws (the redirect is refused).
function projectRoots(cwd) {
  const roots = [];
  for (const start of [cwd, process.cwd()]) {
    if (typeof start !== 'string' || start === '') continue;
    const real = realpathSync(start);
    roots.push(real);
    for (let d = real; ; d = dirname(d)) {
      if (existsSync(join(d, '.git'))) { roots.push(d); break; }
      if (dirname(d) === d) break;
    }
  }
  return roots;
}
function tmpRedirectAllowed(r, cwd) {
  if (!['>', '>>', '>|'].includes(r.operator) || !r.target.startsWith('/tmp/') || r.target.length === '/tmp/'.length) return false;
  if (/[$`*?[\]{}~\\]/.test(r.target) || /(^|\/)\.\.(\/|$)/.test(r.target)) return false;
  let tmp;
  let dir;
  let roots;
  try {
    tmp = realpathSync('/tmp');
    dir = realpathSync(r.target.slice(0, r.target.lastIndexOf('/')));
    roots = projectRoots(cwd);
  } catch {
    return false;
  }
  if (!under(dir, tmp) || roots.some((root) => under(dir, root))) return false;
  try {
    const st = lstatSync(r.target);
    return st.isFile() && st.nlink === 1;
  } catch (e) {
    return e.code === 'ENOENT';
  }
}

// The read-only sentence without the commands in omitted (those that OMC_BASH_INTERCEPT refuses): the refusal must not name them as allowed.
const readonlyAllowedSummary = (omitted) => `read-only commands (${[...READONLY_COMMANDS.keys()].filter((name) => !omitted.has(name)).join(', ')}), xargs with those commands, omc state read/list-active/get-status, git ${[...GIT_READONLY_SUBCOMMANDS].join(', ')}, gh pr view, diff, list and checks, gh run view and list`;
export const VERIFY_ALLOWED_SUMMARY = 'tests, builds and scripts; file writes only to /tmp/, .omc/ and /dev/null';

const commandName = (word) => word.split(/[\\/]/).pop().toLowerCase();

// The command word as the shell runs it: a bare name, or a path under /bin or /usr/bin (a file with the same name elsewhere is not the command).
const commandPathAllowed = (raw) => !raw.includes('/') || /^\/(?:usr\/)?bin\/[^/]+$/.test(raw);

// Options of one command, read as getopt reads them: a forbidden letter anywhere in a cluster or glued to a value counts.
/** The most words one brace expansion may make: a longer one is refused, since the expansion runs before the command is read. */
const MAX_BRACE_WORDS = 256;
/**
 * The first `{...}` of a word whose braces at depth one hold a comma: its start, its end and the commas at depth one; null when none.
 * One pass with a stack of open braces, so a word of unclosed braces costs linear time.
 */
function commaGroup(word, braceChars) {
  const open = [];
  let first = null;
  for (let i = 0; i < word.length; i++) {
    if (braceChars && !braceChars[i]) continue;
    const char = word[i];
    if (char === '{') open.push({ start: i, commas: [] });
    else if (char === ',') open.at(-1)?.commas.push(i);
    else if (char === '}' && open.length > 0) {
      const group = open.pop();
      if (group.commas.length > 0 && (first === null || group.start < first.start)) first = { start: group.start, end: i, commas: group.commas };
    }
  }
  return first;
}

// The words a brace expansion makes of one word (`{-delete,-print}` is two words, as the shell runs them); `{}` and a group without a
// comma stay one word; a group inside an alternative is expanded with it. null when it makes more than MAX_BRACE_WORDS words.
function braceWords(word, braceChars) {
  const group = commaGroup(word, braceChars);
  if (group === null) return [word];
  const bounds = [group.start, ...group.commas, group.end];
  const words = [];
  for (let k = 0; k + 1 < bounds.length; k++) {
    const expanded = braceWords(
      word.slice(0, group.start) + word.slice(bounds[k] + 1, bounds[k + 1]) + word.slice(group.end + 1),
      braceChars && [...braceChars.slice(0, group.start), ...braceChars.slice(bounds[k] + 1, bounds[k + 1]), ...braceChars.slice(group.end + 1)],
    );
    if (expanded === null) return null;
    words.push(...expanded);
    if (words.length > MAX_BRACE_WORDS) return null;
  }
  return words;
}

// A brace sequence ({1..3}, {a..c}, {1..3..2}) is not expanded here: its words are left as written. A word left with one refuses the
// command when it starts with - or {- (it can be an option) or when the command has an operand limit (uniq has no room for it).
// The check runs on the words after the comma groups are expanded, as the shell passes them; the other words pass as before.
// Each brace group is matched on its own, so a word of many dots and no closing brace costs linear time.
function hasBraceSequence(word) {
  for (const group of word.matchAll(/\{[^{},]*\}/g)) if (group[0].includes('..')) return true;
  return false;
}

// The words of a command as the shell passes them after brace expansion, or a refusal: { ok: true, reason: null, args }. braceChars[k] holds one
// flag per character of words[k] (see bash-segments.mjs): only a brace or a comma flagged true, that is one the shell reads as written, opens or
// separates a brace list; a quoted or escaped brace is passed as written. Without flags (undefined) every word expands.
function braceArgs(words, operandLimited, braceChars) {
  const expanded = words.map((w, k) => braceWords(w, braceChars?.[k]));
  if (expanded.includes(null)) return refuse('brace expansion too large');
  const args = expanded.flat();
  if (args.some((a) => hasBraceSequence(a) && (a.startsWith('-') || a.startsWith('{-') || operandLimited))) {
    return refuse('brace sequence ({x..y}) makes an option or an operand the command reads');
  }
  return { ok: true, reason: null, args };
}

// A command name with a brace sequence, or one that a brace expansion makes of such a name, is refused in both profiles.
const commandSequence = (name) => {
  const words = braceWords(name);
  return words === null || words.some(hasBraceSequence);
};

// The command name is a word with an unquoted brace list: the shell runs one of its alternatives (`{rm,x}` runs rm or x), so verify refuses it as it
// refuses a brace sequence. The name is the word before the unwrapped arguments; its flags are those of the segment (braceChars), or none when the
// name is rebuilt by an unwrapper, and then every brace counts.
function braceListName(words, braceChars, name, args) {
  const at = words.length - 1 - args.length;
  if (at >= 0 && argsFlags(words, braceChars, args) !== undefined) return commaGroup(words[at], braceChars[at]) !== null;
  return commaGroup(name, undefined) !== null;
}

function optionsAllowed(rule, words, braceChars) {
  const braced = braceArgs(words, rule.operands !== undefined, braceChars);
  if (!braced.ok) return braced;
  const args = braced.args;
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

// The global options and the subcommand are read from the words as the shell passes them, before brace expansion: a brace in them is
// refused, so `git -C '{.,status}' push` is not read as `git -C . status push`. The words after the subcommand are expanded first.
function gitArgv(words, braceChars) {
  let i = 0;
  while (i < words.length && words[i].startsWith('-')) {
    const a = words[i];
    if (/[{}]/.test(a)) return refuse('brace in a git global option');
    if (a === '-C') {
      if (words[i + 1] === undefined || !gitDirAllowed(words[i + 1])) return refuse('git -C outside the working directory');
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
    if (!a.includes('=') && longOption(GIT_GLOBAL_SEPARATE_VALUE_LONGS, name) !== undefined) return refuse(`git ${name} with its value in the next word`);
    i++;
  }
  const sub = words[i];
  if (sub === undefined) return refuse('git without a subcommand');
  if (/[{}]/.test(sub)) return refuse('brace in the git subcommand');
  if (!GIT_READONLY_SUBCOMMANDS.has(sub)) return refuse(`git ${sub} is not read-only`);
  const braced = braceArgs(words.slice(i + 1), false, braceChars?.slice(i + 1));
  if (!braced.ok) return braced;
  const { shorts, longs } = parseGetopt(braced.args);
  if (shorts.includes('O')) return refuse(`git ${sub} -O`);
  const long = longs.find((l) => longOption(GIT_SUB_FORBIDDEN_LONGS, l) !== undefined);
  if (long !== undefined) return refuse(`git ${sub} ${long}`);
  return ALLOW;
}

// gh pr view, diff, list and checks, and gh run view and list: the subcommands that read a pull request or a workflow run.
const GH_READONLY_SUBCOMMANDS = new Map([['pr', new Set(['view', 'diff', 'list', 'checks'])], ['run', new Set(['view', 'list'])]]);

function ghArgv(args) {
  // --web (also --web=...) and -w (also inside a bundle of short flags) open the page in a browser instead of printing it
  if (args.some((a) => /^--web(=|$)/.test(a) || /^-[A-Za-z]*w/.test(a))) return refuse('gh --web opens a browser');
  const [group, sub] = args;
  if (!GH_READONLY_SUBCOMMANDS.get(group)?.has(sub)) return refuse(`gh ${group ?? ''} ${sub ?? ''} is not read-only`.trim());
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
function xargsArgv(args, braceChars) {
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
  return readonlyArgv(args.slice(i), XARGS_COMMANDS, false, braceChars?.slice(i));
}

// One simple command (its words, without redirections and assignments) against the command table.
// The flags of the arguments an unwrapper returned: they keep the flags of the segment words only while the arguments are the last words, in
// order. A rebuilt list (env -S, eval) has none, so its words expand as before.
function argsFlags(words, braceChars, args) {
  return braceChars && args.length <= words.length && args.every((a, j) => a === words[words.length - args.length + j])
    ? braceChars.slice(words.length - args.length)
    : undefined;
}

// braceChars: the flags of words (see braceArgs), or undefined.
function readonlyArgv(words, table, top, braceChars) {
  if (words.length === 0) return refuse('no command');
  if (top && commandName(words[0]) === 'xargs') return xargsArgv(words.slice(1), braceChars?.slice(1));
  if (top && omcStateCommand(words)) return ALLOW;
  const unwrapped = unwrapCommand(words);
  if (!unwrapped) return refuse(`${words[0]} runs nothing`);
  if (unwrapped.xargs) return refuse('xargs behind a wrapper');
  const argsChars = argsFlags(words, braceChars, unwrapped.args);
  const rule = table.get(unwrapped.name);
  if (rule === undefined) return refuse(`${unwrapped.name} is not read-only`);
  const raw = words[words.length - 1 - unwrapped.args.length];
  if (!commandPathAllowed(raw)) return refuse(`${raw} is not a command of the system path`);
  if (unwrapped.name === 'git') return gitArgv(unwrapped.args, argsChars);
  if (unwrapped.name === 'gh') return ghArgv(unwrapped.args);
  return optionsAllowed(rule, unwrapped.args, argsChars);
}

// The team API of a team worker (`omc team api ...`): the protocol calls that claim tasks and write the worker's status. Only a team worker
// gets it (options.teamApi); a role that runs as a subagent does not change the team state. Only the verbs a worker is told to call are
// allowed: broadcast, cleanup and the leader verbs are refused. The list is the same as WORKER_TEAM_API_VERBS in src/hooks/bridge.ts and
// templates/hooks/pre-tool-use.mjs.
const TEAM_API_WORKER_VERBS = new Set(['claim-task', 'transition-task-status', 'mailbox-list', 'mailbox-mark-delivered', 'read-task', 'release-task-claim', 'renew-task-claim', 'send-message', 'write-task-checkpoint']);
// The team API a read-only role may call, with or without the worker flag: the verbs that write nothing (list-tasks and read-config read the task list and
// the team config in src/team/api-interop.ts, and the leader-only checks there run for writing operations only), and --help in place of a verb.
const TEAM_API_READ_VERBS = new Set(['list-tasks', 'read-config', '--help']);
// The bridge form of the same call, which OMC writes when `omc` is not on PATH (formatOmcCliInvocation, src/utils/omc-cli-rendering.ts):
// `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api ...`. The program word must be spelled that way in the source text (rawWords): a single-quoted
// or unquoted spelling names a file called `$CLAUDE_PLUGIN_ROOT` in the working directory, not the plugin, and is refused. Nothing else counts as the team API.
const TEAM_API_BRIDGE_PROGRAM_TEXT = '"$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs';
// The verb of an `omc team api <verb>` or bridge command, or undefined.
const teamApiVerb = (segment) => {
  const { words, rawWords } = segment;
  if (words.length >= 4 && commandPathAllowed(words[0]) && commandName(words[0]) === 'omc' && words[1] === 'team' && words[2] === 'api') return words[3];
  if (words.length >= 5 && words[0] === 'node' && rawWords[1] === TEAM_API_BRIDGE_PROGRAM_TEXT && words[2] === 'team' && words[3] === 'api') return words[4];
  return undefined;
};

// The protocol file of a team worker: an Edit under its own worker directory (the read profile writes its status and heartbeat there).
const ownWorkerFile = (dir, file) => typeof dir === 'string' && dir !== '' && typeof file === 'string' && resolve(file).startsWith(resolve(dir) + sep);

function readonlySegment(segment, options) {
  if (segment.operatorBefore === '&') return refuse('background job (&)');
  if (segment.assignments.length > 0) return refuse('assignment before the command');
  if (segment.braced !== null) return refuse(`brace expansion in ${segment.braced}: bash expands it into options`);
  for (const r of segment.redirects) {
    if (!READONLY_REDIRECTS.some((a) => a.operator === r.operator && a.fd === r.fd && a.target === r.target) && !tmpRedirectAllowed(r, options.cwd)) {
      return refuse(`redirection ${r.operator}${r.target}`);
    }
  }
  const verb = teamApiVerb(segment);
  if (options.teamApi && TEAM_API_WORKER_VERBS.has(verb)) return ALLOW;
  if (TEAM_API_READ_VERBS.has(verb)) return ALLOW;
  return readonlyArgv(segment.words, READONLY_COMMANDS, true, segment.braceChars);
}

function evaluateReadonly(command, options) {
  // The rendered stdin forms of `omc team api` carry a quoted here-document whose body is data. teamApiCommandHead
  // recognizes only the exact rendered text and JSON forms and returns every other command unchanged, so any other
  // here-document still reaches the splitter and is refused there.
  const split = splitSimpleCommands(options.teamApi ? teamApiCommandHead(command) : command);
  if (!split.ok) return refuse(split.reason);
  for (const segment of split.segments) {
    const verdict = readonlySegment(segment, options);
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

function verifySegment(segment, depth) {
  for (const r of segment.redirects) {
    const verdict = verifyRedirect(r);
    if (!verdict.ok) return verdict;
  }
  if (segment.words.length === 0) return ALLOW;
  const unwrapped = unwrapCommand(segment.words);
  if (!unwrapped) return ALLOW;
  const { name, args } = unwrapped;
  const argsChars = argsFlags(segment.words, segment.braceChars, args);
  if (commandSequence(name)) return refuse('brace sequence in the command name');
  if (braceListName(segment.words, segment.braceChars, name, args)) return refuse('brace list in the command name');
  if (segment.redirects.some((r) => r.operator === '<<' || r.operator === '<<-') && !HEREDOC_INTERPRETERS.has(name)) {
    return refuse(`${name} reads a here-document`);
  }
  if (name === 'eval') return evaluateVerify(args.join(' '), depth + 1);
  if (SHELL_NAMES.has(name)) {
    const text = shellCommandText(args, name);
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
  if (name === 'find') return optionsAllowed(READONLY_COMMANDS.get('find'), args, argsChars);
  if (name === 'git') return gitArgv(args, argsChars);
  return ALLOW;
}

function evaluateVerify(command, depth) {
  if (depth > MAX_DEPTH) return refuse('shell text nested deeper than 3 levels');
  const split = splitSimpleCommands(command, { heredocStdin: true });
  if (!split.ok) return refuse(split.reason);
  for (const segment of split.segments) {
    const verdict = verifySegment(segment, depth);
    if (!verdict.ok) return verdict;
  }
  return ALLOW;
}

// The verdict on a command text under a profile: { ok: true } or { ok: false, reason }. options.cwd is the hook working directory (see projectRoots).
export function evaluateRoleBash(command, profile, options = {}) {
  // bash drops a NUL byte, so `r<NUL>m` runs rm while the text the guard reads has an unknown name: the whole text is refused, in both profiles.
  if (command.includes('\0')) return refuse('a NUL byte in the command: bash drops it, so the text the guard reads is not the text that runs');
  if (profile === 'readonly') return evaluateReadonly(command, options);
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

// OMC_ROLE_BASH_GUARD: shadow (default; any other value too; rows only), deny (refuses) or off (no judging).
export function roleBashGuardMode(env = process.env) {
  const value = String(env.OMC_ROLE_BASH_GUARD ?? '').trim();
  return ROLE_BASH_GUARD_MODES.includes(value) ? value : 'shadow';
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
// The conflict_resolve tool rewrites one conflict block of a file (conflict_list only reads).
const CONFLICT_RESOLVE_TOOL = /(^|__)conflict_resolve$/;
// Tools that write whatever their arguments are: files (the patch tools, edit_file), the search index (store_add), GitHub, GitLab, chats and the devices of the home.
const ALWAYS_WRITE_TOOL = /(^|__)(apply_patch|apply_patch_undo|text_edit|edit_file|store_add|github_publish|gitlab_write|message_channel|room_send|telegram_send_file|ha_call_service|voice_call|a2a_send|a2a_cancel)$/;

// Whether a profile judges a tool at all: Bash, Monitor and PowerShell always; the read-only profile also the file writers and the debug tool it refuses.
export function roleGuardsTool(profile, toolName) {
  if (toolName === 'Bash' || toolName === 'Monitor' || toolName === 'PowerShell' || SANDBOX_TOOL_PATTERN.test(toolName)) return true;
  return profile === 'readonly' && (
    toolName === 'Edit' || toolName === 'Write' || toolName === 'NotebookEdit' || toolName === 'MultiEdit' || /(^|__)ast_grep_replace$/.test(toolName)
    || BINARY_WRITE_TOOL.test(toolName) || LSP_REPLACE_TOOL.test(toolName) || LSP_RENAME_TOOL.test(toolName)
    || OC_PATH_TOOL.test(toolName) || DEBUG_TOOL.test(toolName) || OFFLOAD_TOOL.test(toolName) || CONFLICT_RESOLVE_TOOL.test(toolName) || ALWAYS_WRITE_TOOL.test(toolName)
  );
}

// The verdict on one tool call of a role: { ok, reason }. Bash and Monitor run the command text under the profile. PowerShell is never refused: its
// text is not read, so its verdict carries enforce false and the call is only logged (would-deny). The read-only profile refuses the file writers, ast_grep_replace unless dryRun is true,
// the binary tools that change the project or run code (binary_edit, binary_script), lsp_replace_symbol, lsp_rename with apply true,
// oc_path set unless dryRun is true, the debug actions that are not inspection, offload_task with a target (generate writes
// the target), conflict_resolve, and the tools that always write (ALWAYS_WRITE_TOOL).
export function evaluateRoleToolCall(profile, toolName, toolInput, options = {}) {
  if (toolName === 'Bash' || toolName === 'Monitor') {
    return evaluateRoleBash(typeof toolInput?.command === 'string' ? toolInput.command : '', profile, options);
  }
  if (SANDBOX_TOOL_PATTERN.test(toolName)) {
    // The bash runs of a sandbox call are read under the profile. A python or node run is refused: the profile cannot read a program
    // in those languages, and the sandbox guard checks only its imports.
    for (const run of sandboxRuns(toolName, toolInput)) {
      if (run.language !== 'bash') return refuse(`${toolName} runs ${run.language || 'code'}, which the role guard does not read`);
      const verdict = evaluateRoleBash(run.code, profile, { cwd: options.cwd });
      if (!verdict.ok) return verdict;
    }
    return ALLOW;
  }
  if (toolName === 'PowerShell') return { ...refuse('PowerShell commands are not read by the role guard'), enforce: false };
  if (profile === 'readonly' && toolName === 'Edit') {
    return ownWorkerFile(options.ownWorkerDir, toolInput?.file_path) ? ALLOW : refuse('Edit writes files outside the worker directory');
  }
  if (profile === 'readonly' && (toolName === 'Write' || toolName === 'NotebookEdit' || toolName === 'MultiEdit')) return refuse(`${toolName} writes files`);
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
  if (profile === 'readonly' && CONFLICT_RESOLVE_TOOL.test(toolName)) return refuse(`${toolName} rewrites a conflict block of a file`);
  if (profile === 'readonly' && ALWAYS_WRITE_TOOL.test(toolName)) return refuse(`${toolName} writes`);
  return ALLOW;
}

// The sentence that names what the profile allows, in a refusal. omitted: the command names left out of the read-only list.
export const roleBashAllowedSummary = (profile, omitted = new Set()) => (profile === 'readonly' ? readonlyAllowedSummary(omitted) : VERIFY_ALLOWED_SUMMARY);
