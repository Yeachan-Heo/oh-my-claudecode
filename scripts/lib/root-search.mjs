// Root search guard (OMC_ROOT_SEARCH_GUARD=1, read by pre-tool-enforcer.mjs). A recursive search of the filesystem root or of the home
// directory walks every file below it and can take hours to days. rootSearchTarget finds such searches in Grep, Glob and Bash calls.
// The refusal text is ported from oh-my-pi (packages/coding-agent/src/prompts/tools/root-search-refused.md, MIT); the prefix
// OMC_ALLOW_ROOT_SEARCH=1 of a Bash command replaces its -allow-root flag, which find and rg do not have.
import { realpathSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, parse, resolve } from 'path';
import { isBroadDirectory } from './broad-directory.mjs';
import { tokenizeBash, walkBashParts, wordValue } from './shell-parse.mjs';
import { GIT_WRAPPERS, wrapperTakesValue } from './shell-wrappers.mjs';

const ALLOW_PREFIX = 'OMC_ALLOW_ROOT_SEARCH=1';
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// The characters that make a path segment a glob rather than a name.
const GLOB_CHARACTER = /[*?[\]{}]/;
// A search limited to this many levels or fewer is not recursive in the sense of the guard (find -maxdepth, tree -L, du and rg or fd -d).
const SHALLOW_DEPTH = 3;
// Words the shell reads before the command it runs (if, then, do...): the command after them is the one that runs.
const CONTROL_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', '!', '{', '}']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// These read standard input when they get no path, so a command fed by a pipe does not search the working directory.
const STDIN_SEARCHERS = new Set(['rg', 'ag', 'ack']);
// $HOME and ${HOME}, bare or in double quotes, with an optional slash: the home directory in a word the shell expands.
const HOME_VARIABLE = /^"?\$\{?HOME\}?\/?"?$/;
// A short option cluster (-r, -rn, -R) or a long one written with its dashes.
const isShortCluster = (text) => /^-[^-]/.test(text);
const isOption = (text) => text.startsWith('-') && text !== '-';
const commandName = (text) => text.split(/[\\/]/).pop().toLowerCase();
const literalPart = (part) =>
  part.kind === 'lit' || part.kind === 'single' || (part.kind === 'double' && part.parts.every((p) => p.kind === 'lit'));

function realOf(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

// The real home directory, or null when there is none.
function homeOf(home) {
  if (typeof home !== 'string' || home === '') return null;
  const resolved = resolve(home);
  return realOf(resolved) ?? resolved;
}

// The absolute path a text names, or null when it names the home directory and there is none. A leading ~ means the home directory
// when tilde is true (a Bash word that starts with an unquoted ~, and the path fields of the tools).
function absolutePath(text, ctx, tilde) {
  if (tilde && (text === '~' || text.startsWith('~/'))) return ctx.home === null ? null : resolve(ctx.home, text.slice(2));
  if (isAbsolute(text)) return text;
  return ctx.cwd === null ? null : resolve(ctx.cwd, text);
}

function refusalText(root, home) {
  const what =
    root === parse(root).root ? 'the filesystem root' : root === home ? 'the home directory' : 'a directory that holds the home directory';
  return [
    `Refusing to search ${what} \`${root}\`. You most likely did not mean this. Searching it walks every file below it, which can take hours to days.`,
    'Search the directory you actually need instead: the workspace (omit `path` or pass `.`), the project root, or a specific subdirectory.',
    `Only when the user explicitly asked for such a search, run it in Bash with the prefix ${ALLOW_PREFIX}, for example \`${ALLOW_PREFIX} find / -name x\`.`,
  ].join('\n');
}

// { root, reason } when the path (absolute, or null when unknown) is a broad directory, null otherwise.
function rootAt(path, ctx) {
  const real = path === null ? null : realOf(path);
  if (real === null || !isBroadDirectory(real, ctx.home)) return null;
  return { root: real, reason: refusalText(real, ctx.home) };
}

// The path field of Grep and Glob: the working directory when it is missing.
function searchPath(path, ctx) {
  if (typeof path !== 'string' || path.trim() === '') return ctx.cwd;
  return absolutePath(path, ctx, true);
}

// The literal directory a Glob pattern starts from: the segments before the first glob segment. /**/x gives '', ~/**\/x gives ~,
// projekty/*\/**\/x gives projekty.
function globLiteralOf(pattern) {
  const literal = [];
  for (const segment of pattern.split('/')) {
    if (GLOB_CHARACTER.test(segment)) break;
    literal.push(segment);
  }
  return literal.join('/');
}

// A Glob with a ** segment reads every file below the directory its pattern starts from: an absolute or ~ pattern names it, and a relative
// one is below the path field (or the working directory when the field is missing). A pattern without ** reads one level and is not judged.
function globTarget(input, ctx) {
  if (typeof input.pattern !== 'string') return rootAt(searchPath(input.path, ctx), ctx);
  if (!input.pattern.split('/').includes('**')) return null;
  const literal = globLiteralOf(input.pattern);
  if (isAbsolute(input.pattern) || input.pattern === '~' || input.pattern.startsWith('~/')) {
    return rootAt(absolutePath(literal || '/', ctx, true), ctx);
  }
  const base = searchPath(input.path, ctx);
  return rootAt(literal === '' ? base : resolve(base, literal), ctx);
}

// The path a Bash word names. A word the shell expands is known only as $HOME or ${HOME} (with the quotes and the slash it may have);
// any other expansion is unknown, and so is a word with a $ in it.
function bashOperand(word, src, ctx) {
  if (!word.parts.every(literalPart)) return HOME_VARIABLE.test(src.slice(word.start, word.end)) ? ctx.home : null;
  const first = word.parts[0];
  const tilde = first?.kind === 'lit' && first.text.startsWith('~');
  return absolutePath(wordValue(word, src), ctx, tilde);
}

// The simple commands of a token list, each as its word tokens and whether a pipe feeds it. A redirection leaves out its target word,
// a here-document has none.
function simpleCommands(tokens) {
  const commands = [];
  let words = [];
  let piped = false;
  let skipTarget = false;
  for (const token of tokens) {
    if (token.type === 'op') {
      if (words.length > 0) commands.push({ words, piped });
      words = [];
      skipTarget = false;
      piped = token.value === '|' || token.value === '|&';
    } else if (token.type === 'redir') {
      if (token.target === undefined) skipTarget = true;
    } else if (token.type === 'word') {
      if (skipTarget) skipTarget = false;
      else words.push(token);
    }
  }
  if (words.length > 0) commands.push({ words, piped });
  return commands;
}

// The token lists of a Bash text, each with the text its offsets refer to: the text itself, then the lists of every substitution
// in it (the text of a backtick is the one its tokens were read from).
function tokenLists(tokens, src) {
  const lists = [{ tokens, src }];
  walkBashParts(tokens, (part) => {
    if (part.tokens) lists.push({ tokens: part.tokens, src: part.kind === 'backtick' ? part.text : src });
  });
  return lists;
}

// The operands of find: the starting points before its first expression. -H, -L, -P and -O take no operand.
function findOperands(args) {
  const paths = [];
  for (const arg of args) {
    if (/^-(H|L|P|O\d*)$/.test(arg.text) || arg.text === '--') continue;
    if (arg.text.startsWith('-') || arg.text === '(' || arg.text === '!') break;
    paths.push(arg);
  }
  return paths;
}

const positionals = (args) => args.filter((arg) => !isOption(arg.text));

// The option letter of a short cluster that takes a value (the -t of -tpy, the -A of -A2): its value is the rest of the word, or the next word.
const valueLetter = (text, valued) => [...text.slice(1)].find((letter) => valued.short.includes(letter));

// The arguments without the values of the options that take one. The options themselves stay, so the flags are still read.
function withoutOptionValues(args, valued) {
  const kept = [];
  for (let i = 0; i < args.length; i += 1) {
    const { text } = args[i];
    kept.push(args[i]);
    if (text.startsWith('--')) {
      if (!text.includes('=') && valued.long.includes(text)) i += 1;
    } else if (isShortCluster(text)) {
      const letter = valueLetter(text, valued);
      if (letter !== undefined && text.indexOf(letter) === text.length - 1) i += 1;
    }
  }
  return kept;
}

// The operands of a pattern search (grep, rg, ag, ack): the first operand is the pattern, unless -e or -f gives one, or --files
// lists files without a pattern.
function patternOperands(args, valued) {
  const paths = positionals(withoutOptionValues(args, valued));
  const patternGiven = args.some(
    (arg) => /^--(regexp|file)(=|$)/.test(arg.text) || (isShortCluster(arg.text) && ['e', 'f'].includes(valueLetter(arg.text, valued))),
  );
  const noPattern = args.some((arg) => arg.text === '--files');
  return patternGiven || noPattern ? paths : paths.slice(1);
}

const recursiveGrep = (arg) =>
  arg.text === '--recursive' || arg.text === '--dereference-recursive' || (isShortCluster(arg.text) && /[rR]/.test(arg.text));
const recursiveLs = (arg) => isShortCluster(arg.text) && arg.text.includes('R');

// The options that take a value, per searcher (see withoutOptionValues). Their values are not operands. Long names take the value
// as the next word unless written with =.
const FD_VALUES = {
  short: 'dtEeSojc',
  long: [
    '--base-directory', '--changed-before', '--changed-within', '--color', '--exclude', '--extension', '--format',
    '--ignore-file', '--max-buffer-time', '--max-depth', '--max-results', '--min-depth', '--owner', '--path-separator',
    '--search-path', '--size', '--threads', '--type',
  ],
};
const VALUE_OPTIONS = {
  rg: {
    short: 'ABCdEefgjmMrtT',
    long: [
      '--after-context', '--before-context', '--color', '--colors', '--context', '--context-separator', '--dfa-size-limit',
      '--encoding', '--engine', '--field-context-separator', '--field-match-separator', '--file', '--glob', '--hostname-bin',
      '--hyperlink-format', '--iglob', '--ignore-file', '--max-columns', '--max-count', '--max-depth', '--max-filesize',
      '--path-separator', '--pre', '--pre-glob', '--regex-size-limit', '--regexp', '--replace', '--sort', '--sortr', '--threads',
      '--type', '--type-add', '--type-clear', '--type-not',
    ],
  },
  grep: {
    short: 'ABCDdefm',
    long: [
      '--after-context', '--before-context', '--binary-files', '--context', '--devices', '--directories', '--exclude',
      '--exclude-dir', '--exclude-from', '--file', '--group-separator', '--include', '--label', '--max-count', '--regexp',
    ],
  },
  ag: {
    short: 'ABCGgmpW',
    long: ['--depth', '--file-search-regex', '--ignore', '--path-to-ignore', '--pager'],
  },
  ack: {
    short: 'ABC',
    long: [
      '--after-context', '--before-context', '--context', '--ignore-dir', '--ignore-directory', '--ignore-file', '--match',
      '--pager', '--type', '--type-add', '--type-set',
    ],
  },
  fd: FD_VALUES,
  fdfind: FD_VALUES,
  ls: {
    short: 'IwT',
    long: ['--block-size', '--format', '--hide', '--ignore', '--sort', '--tabsize', '--time-style', '--width'],
  },
  tree: { short: 'LPIHTo', long: ['--charset', '--filelimit', '--timefmt'] },
  du: { short: 'BtdX', long: ['--block-size', '--exclude', '--exclude-from', '--files0-from', '--max-depth', '--threshold', '--time-style'] },
};

// The operands each recursive search reads, from the arguments after its name ({ word, text } items); null when it does not recurse.
// fd takes its pattern first, and the operands after it are the paths. tree and du always recurse.
const SEARCHERS = {
  find: (args) => findOperands(args),
  fd: (args, valued) => positionals(withoutOptionValues(args, valued)).slice(1),
  fdfind: (args, valued) => positionals(withoutOptionValues(args, valued)).slice(1),
  rg: patternOperands,
  ag: patternOperands,
  ack: patternOperands,
  grep: (args, valued) => (args.some(recursiveGrep) ? patternOperands(args, valued) : null),
  ls: (args, valued) => (args.some(recursiveLs) ? positionals(withoutOptionValues(args, valued)) : null),
  tree: (args, valued) => positionals(withoutOptionValues(args, valued)),
  du: (args, valued) => positionals(withoutOptionValues(args, valued)),
};

// The flags of each searcher that give its depth limit: find -maxdepth N, tree -L N, du, fd and rg -d N.
const DEPTH_FLAGS = {
  find: ['-maxdepth'],
  tree: ['-L'],
  du: ['-d', '--max-depth'],
  fd: ['-d', '--max-depth'],
  fdfind: ['-d', '--max-depth'],
  rg: ['-d', '--max-depth'],
};

// True when the search is limited to SHALLOW_DEPTH levels or fewer.
function isShallow(name, args) {
  const flags = Object.hasOwn(DEPTH_FLAGS, name) ? DEPTH_FLAGS[name] : [];
  return args.some((arg, i) => {
    const flag = flags.find((f) => arg.text === f || arg.text.startsWith(`${f}=`));
    if (flag === undefined) return false;
    const value = arg.text === flag ? args[i + 1]?.text : arg.text.slice(flag.length + 1);
    return /^\d+$/.test(value ?? '') && Number(value) <= SHALLOW_DEPTH;
  });
}

// The index of the word after the wrapper at values[at]: its options, the value of each option that takes one, and the operands
// that the wrapper skips (timeout's duration).
function wrapperEnd(values, at, spec) {
  let i = at + 1;
  while (i < values.length) {
    const text = values[i];
    if (text === '--') {
      i += 1;
      break;
    }
    if (!isOption(text)) break;
    i += wrapperTakesValue(spec.val, text) ? 2 : 1;
  }
  return i + (spec.skip ?? 0);
}

// The root a Bash simple command searches, or null. A leading OMC_ALLOW_ROOT_SEARCH=1 assignment lets this one command run. piped: a pipe
// feeds the command its input.
function commandTarget(words, src, ctx, piped) {
  const values = words.map((word) => wordValue(word, src));
  let allowed = false;
  let i = 0;
  for (;;) {
    if (i >= values.length) return null;
    const text = values[i];
    if (ASSIGNMENT.test(text)) {
      if (text === ALLOW_PREFIX) allowed = true;
      i += 1;
      continue;
    }
    if (CONTROL_WORDS.has(text)) {
      i += 1;
      continue;
    }
    const name = commandName(text);
    if (SHELLS.has(name)) {
      // bash -c 'script' (and -lc, -xc...) runs the script as a command line of its own.
      if (allowed) return null;
      let k = i + 1;
      while (k < values.length && isOption(values[k]) && !(isShortCluster(values[k]) && values[k].includes('c'))) k += 1;
      const runsScript = k + 1 < values.length && isShortCluster(values[k]) && values[k].includes('c');
      return runsScript ? bashTarget(values[k + 1], ctx) : null;
    }
    if (Object.hasOwn(SEARCHERS, name)) {
      const args = words.slice(i + 1).map((word, k) => ({ word, text: values[i + 1 + k] }));
      if (allowed || isShallow(name, args)) return null;
      const operands = SEARCHERS[name](args, VALUE_OPTIONS[name]);
      if (operands === null) return null;
      if (operands.length === 0) return piped && STDIN_SEARCHERS.has(name) ? null : rootAt(ctx.cwd, ctx);
      return operands.map((arg) => rootAt(bashOperand(arg.word, src, ctx), ctx)).find(Boolean) ?? null;
    }
    const spec = Object.hasOwn(GIT_WRAPPERS, name) ? GIT_WRAPPERS[name] : null;
    // A wrapper whose options are scanned (su, sg, strace...) is not read here: the command it runs is unknown.
    if (spec === null || spec.scan) return null;
    i = wrapperEnd(values, i, spec);
  }
}

// The context after a cd: the directory the commands that follow it in the same list run in, null when its target is unknown. undefined
// when the command is not a cd.
function afterCd(words, src, ctx) {
  let k = 0;
  while (k < words.length && CONTROL_WORDS.has(wordValue(words[k], src))) k += 1;
  if (k >= words.length || commandName(wordValue(words[k], src)) !== 'cd') return undefined;
  const args = words.slice(k + 1).filter((word) => !isOption(wordValue(word, src)));
  if (args.length === 0) return { ...ctx, cwd: ctx.home };
  if (wordValue(args[0], src) === '-') return { ...ctx, cwd: null };
  return { ...ctx, cwd: bashOperand(args[0], src, ctx) };
}

function bashTarget(command, ctx) {
  if (typeof command !== 'string') return null;
  const { tokens } = tokenizeBash(command);
  for (const list of tokenLists(tokens, command)) {
    let scope = ctx;
    for (const { words, piped } of simpleCommands(list.tokens)) {
      const hit = commandTarget(words, list.src, scope, piped);
      if (hit) return hit;
      scope = afterCd(words, list.src, scope) ?? scope;
    }
  }
  return null;
}

// The root a tool call reads, or null: { root, reason } when the call searches the filesystem root, the home directory or a directory
// that holds the home directory. toolInput: the tool_input of the call; cwd: its working directory; home: the home directory.
export function rootSearchTarget(toolName, toolInput, { cwd, home = homedir() } = {}) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const ctx = {
    cwd: typeof cwd === 'string' && cwd !== '' ? resolve(cwd) : process.cwd(),
    home: homeOf(home),
  };
  if (toolName === 'Bash') return bashTarget(input.command, ctx);
  if (toolName === 'Glob') return globTarget(input, ctx);
  if (toolName === 'Grep') return rootAt(searchPath(input.path, ctx), ctx);
  return null;
}
