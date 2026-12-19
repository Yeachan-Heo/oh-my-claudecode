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
  return isAbsolute(text) ? text : resolve(ctx.cwd, text);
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

// The literal directory an absolute or ~ Glob pattern starts from, when the pattern has a ** segment: the segments before the first
// glob segment. /**/x gives /, /home/*\/** gives /home, ~/**\/x gives ~. Null for a relative pattern or one without **.
function globRootOf(pattern) {
  if (!(isAbsolute(pattern) || pattern === '~' || pattern.startsWith('~/'))) return null;
  const segments = pattern.split('/');
  if (!segments.includes('**')) return null;
  const literal = [];
  for (const segment of segments) {
    if (GLOB_CHARACTER.test(segment)) break;
    literal.push(segment);
  }
  return literal.join('/') || '/';
}

// The Glob path is judged as the directory the pattern starts from when that is broad, otherwise as the path field (or the working
// directory when the field is missing).
function globTarget(input, ctx) {
  const root = typeof input.pattern === 'string' ? globRootOf(input.pattern) : null;
  const found = root === null ? null : rootAt(absolutePath(root, ctx, true), ctx);
  return found ?? rootAt(searchPath(input.path, ctx), ctx);
}

// The path a Bash word names. A word the shell expands is known only as $HOME or ${HOME} (with the quotes and the slash it may have);
// any other expansion is unknown, and so is a word with a $ in it.
function bashOperand(word, src, ctx) {
  if (!word.parts.every(literalPart)) return HOME_VARIABLE.test(src.slice(word.start, word.end)) ? ctx.home : null;
  const first = word.parts[0];
  const tilde = first?.kind === 'lit' && first.text.startsWith('~');
  return absolutePath(wordValue(word, src), ctx, tilde);
}

// The simple commands of a token list, each as its word tokens. A redirection leaves out its target word, a here-document has none.
function simpleCommands(tokens) {
  const commands = [];
  let words = [];
  let skipTarget = false;
  for (const token of tokens) {
    if (token.type === 'op') {
      if (words.length > 0) commands.push(words);
      words = [];
      skipTarget = false;
    } else if (token.type === 'redir') {
      if (token.target === undefined) skipTarget = true;
    } else if (token.type === 'word') {
      if (skipTarget) skipTarget = false;
      else words.push(token);
    }
  }
  if (words.length > 0) commands.push(words);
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

// The operands of a pattern search (grep, rg, ag, ack): the first operand is the pattern, unless -e or -f gives one, or --files
// lists files without a pattern.
function patternOperands(args) {
  const paths = positionals(args);
  const patternGiven = args.some((arg) => /^(-e|-f|--regexp|--file)(=|$)/.test(arg.text));
  const noPattern = args.some((arg) => arg.text === '--files');
  return patternGiven || noPattern ? paths : paths.slice(1);
}

const recursiveGrep = (arg) =>
  arg.text === '--recursive' || arg.text === '--dereference-recursive' || (isShortCluster(arg.text) && /[rR]/.test(arg.text));
const recursiveLs = (arg) => isShortCluster(arg.text) && arg.text.includes('R');

// The operands each recursive search reads, from the arguments after its name ({ word, text } items); null when it does not recurse.
// fd takes its pattern first, and the operands after it are the paths. tree and du always recurse.
const SEARCHERS = {
  find: findOperands,
  fd: (args) => positionals(args).slice(1),
  fdfind: (args) => positionals(args).slice(1),
  rg: patternOperands,
  ag: patternOperands,
  ack: patternOperands,
  grep: (args) => (args.some(recursiveGrep) ? patternOperands(args) : null),
  ls: (args) => (args.some(recursiveLs) ? positionals(args) : null),
  tree: positionals,
  du: positionals,
};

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

// The root a Bash simple command searches, or null. A leading OMC_ALLOW_ROOT_SEARCH=1 assignment lets this one command run.
function commandTarget(words, src, ctx) {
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
    const name = commandName(text);
    if (Object.hasOwn(SEARCHERS, name)) {
      if (allowed) return null;
      const args = words.slice(i + 1).map((word, k) => ({ word, text: values[i + 1 + k] }));
      const operands = SEARCHERS[name](args);
      if (operands === null) return null;
      const hits = operands.length === 0 ? [rootAt(ctx.cwd, ctx)] : operands.map((arg) => rootAt(bashOperand(arg.word, src, ctx), ctx));
      return hits.find(Boolean) ?? null;
    }
    const spec = Object.hasOwn(GIT_WRAPPERS, name) ? GIT_WRAPPERS[name] : null;
    // A wrapper whose options are scanned (su, sg, strace...) is not read here: the command it runs is unknown.
    if (spec === null || spec.scan) return null;
    i = wrapperEnd(values, i, spec);
  }
}

function bashTarget(command, ctx) {
  if (typeof command !== 'string') return null;
  const { tokens } = tokenizeBash(command);
  for (const list of tokenLists(tokens, command)) {
    for (const words of simpleCommands(list.tokens)) {
      const hit = commandTarget(words, list.src, ctx);
      if (hit) return hit;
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
