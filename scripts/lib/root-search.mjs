// Root search guard (OMC_ROOT_SEARCH_GUARD=1, read by pre-tool-enforcer.mjs). A recursive search of the filesystem root or of the home
// directory walks every file below it and can take hours to days. rootSearchTarget finds such searches in Grep, Glob and Bash calls.
// The refusal text is ported from oh-my-pi (packages/coding-agent/src/prompts/tools/root-search-refused.md, MIT); the prefix
// OMC_ALLOW_ROOT_SEARCH=1 of a Bash command replaces its -allow-root flag, which find and rg do not have.
import { realpathSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, parse, resolve } from 'path';
import { isBroadDirectory } from './broad-directory.mjs';
import { tokenizeBash, wordValue } from './shell-parse.mjs';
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
// when tilde is true (a Bash word that starts with an unquoted ~, and the path fields of the tools). A relative text is null when the
// working directory is not known (ctx.cwd null, after a cd to a place that cannot be read).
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

// The path an operand item names: a literal text (the value of --search-path=DIR, env -C DIR) or a Bash word; null when unknown.
function pathOf(item, src, ctx) {
  if (item.literal) return absolutePath(item.text, ctx, false);
  return item.word === undefined ? null : bashOperand(item.word, src, ctx);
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

// Options that take the next word as their value (or a value after = or glued to a short flag). The scanner removes the
// option and its value so a pattern or glob such as / is not mistaken for a search path.
const GREP_VALUE_OPTIONS = {
  short: new Set(['e', 'f', 'm', 'A', 'B', 'C', 'd', 'D']),
  long: new Set([
    '--regexp', '--file', '--max-count', '--label', '--binary-files', '--include', '--exclude',
    '--exclude-from', '--exclude-dir', '--directories', '--devices', '--after-context', '--before-context',
    '--context', '--group-separator',
  ]),
};
const RG_VALUE_OPTIONS = {
  short: new Set(['A', 'B', 'C', 'E', 'e', 'f', 'g', 'j', 'M', 'm', 'r', 't', 'T']),
  long: new Set([
    '--after-context', '--before-context', '--color', '--colors', '--context', '--context-separator',
    '--dfa-size-limit', '--encoding', '--engine', '--field-context-separator', '--field-match-separator',
    '--file', '--glob', '--iglob', '--ignore-file', '--max-columns', '--max-count', '--max-depth',
    '--max-filesize', '--path-separator', '--pre', '--pre-glob', '--regex-size-limit', '--regexp',
    '--replace', '--sort', '--sortr', '--threads', '--type', '--type-add', '--type-clear', '--type-not',
  ]),
};
const AG_VALUE_OPTIONS = {
  short: new Set(['A', 'B', 'C', 'G', 'g', 'm']),
  long: new Set([
    ...RG_VALUE_OPTIONS.long, '--after', '--before', '--depth', '--file-search-regex', '--ignore',
    '--ignore-dir', '--path-to-ignore', '--pager', '--width', '--match', '--output',
  ]),
};

// The operands of a pattern search (grep, rg, ag, ack): the first operand is the pattern, unless -e or -f gives one, or --files
// lists files without a pattern. Option values are consumed by the scanner and never left among the operands.
function scanPatternArgs(args, valueOptions) {
  const filtered = [];
  let patternGiven = false;
  let noPattern = false;
  let recursive = false;
  for (let i = 0; i < args.length; i += 1) {
    const text = args[i].text;
    if (text === '--') {
      filtered.push(...args.slice(i + 1));
      break;
    }
    if (!isOption(text)) {
      filtered.push(args[i]);
      continue;
    }
    if (text.startsWith('--')) {
      const eq = text.indexOf('=');
      const name = eq > 0 ? text.slice(0, eq) : text;
      const inline = eq > 0 ? text.slice(eq + 1) : undefined;
      if (name === '--regexp' || name === '--file') patternGiven = true;
      if (name === '--files') noPattern = true;
      if (name === '--recursive' || name === '--dereference-recursive') recursive = true;
      if (name === '--directories' && (inline ?? args[i + 1]?.text) === 'recurse') recursive = true;
      if (inline === undefined && valueOptions.long.has(name)) i += 1;
      continue;
    }
    const body = text.slice(1);
    let skipNext = false;
    for (let j = 0; j < body.length; j += 1) {
      const flag = body[j];
      if (flag === 'r' || flag === 'R') recursive = true;
      if (flag === 'e' || flag === 'f') patternGiven = true;
      if (flag === 'd') {
        const rest = body.slice(j + 1);
        if ((rest || args[i + 1]?.text) === 'recurse') recursive = true;
        if (rest === '') skipNext = true;
        break;
      }
      if (valueOptions.short.has(flag)) {
        if (body.slice(j + 1) === '') skipNext = true;
        break;
      }
    }
    if (skipNext) i += 1;
  }
  return { positionals: filtered, patternGiven, noPattern, recursive };
}

function patternOperands(args, valueOptions = RG_VALUE_OPTIONS) {
  const { positionals: paths, patternGiven, noPattern } = scanPatternArgs(args, valueOptions);
  return patternGiven || noPattern ? paths : paths.slice(1);
}

const recursiveGrep = (arg) =>
  arg.text === '--recursive' || arg.text === '--dereference-recursive' || (isShortCluster(arg.text) && /[rR]/.test(arg.text));
const recursiveLs = (arg) => arg.text === '--recursive' || (isShortCluster(arg.text) && arg.text.includes('R'));

// grep -d and --directories take a value: the word after them is neither the pattern nor a path. -d recurse (also as two words after
// --directories, or --directories=recurse) makes the search recurse.
function grepOperands(args) {
  const scanned = scanPatternArgs(args, GREP_VALUE_OPTIONS);
  const recursive = scanned.recursive || args.some((arg) => recursiveGrep(arg));
  if (!recursive) return null;
  return scanned.patternGiven || scanned.noPattern ? scanned.positionals : scanned.positionals.slice(1);
}

// fd reads --search-path and --base-directory as the directories it searches, the value in the next word or after =. Those values are
// neither the pattern nor a path, so a root that follows an option is not taken for the pattern.
const FD_ROOT_OPTIONS = ['--search-path', '--base-directory'];
function fdOperands(args) {
  const roots = [];
  const rest = [];
  for (let k = 0; k < args.length; k += 1) {
    const { text } = args[k];
    const eq = text.indexOf('=');
    if (eq > 0 && FD_ROOT_OPTIONS.includes(text.slice(0, eq))) {
      roots.push({ text: text.slice(eq + 1), literal: true });
    } else if (FD_ROOT_OPTIONS.includes(text)) {
      roots.push(args[k + 1] ?? { word: undefined });
      k += 1;
    } else {
      rest.push(args[k]);
    }
  }
  return [...roots, ...positionals(rest).slice(1)];
}

// The operands each recursive search reads, from the arguments after its name ({ word, text } items); null when it does not recurse.
// fd takes its pattern first, and the operands after it are the paths. tree and du always recurse.
const SEARCHERS = {
  find: findOperands,
  fd: fdOperands,
  fdfind: fdOperands,
  rg: (args) => patternOperands(args, RG_VALUE_OPTIONS),
  ag: (args) => patternOperands(args, AG_VALUE_OPTIONS),
  ack: (args) => patternOperands(args, AG_VALUE_OPTIONS),
  grep: grepOperands,
  ls: (args) => (args.some(recursiveLs) ? positionals(args) : null),
  tree: positionals,
  du: positionals,
};

// The wrapper options that change the directory the wrapped command runs in.
const CHDIR_OPTIONS = { env: ['-C', '--chdir'], sudo: ['-D', '--chdir'] };

// The directory a directory option gives with its value after = (--chdir=DIR) or glued to a short option (-CDIR), or null.
function gluedValue(chdir, text) {
  if (text.startsWith('--')) {
    const eq = text.indexOf('=');
    return eq > 0 && chdir.includes(text.slice(0, eq)) ? { text: text.slice(eq + 1), literal: true } : null;
  }
  return text.length > 2 && chdir.includes(text.slice(0, 2)) ? { text: text.slice(2), literal: true } : null;
}

// The index of the word after the wrapper at values[at]: its options, the value of each option that takes one, and the operands
// that the wrapper skips (timeout's duration). dir: the directory its chdir options give last (a path item), or null when none.
function wrapperEnd(words, values, at, spec, chdir) {
  let i = at + 1;
  let dir = null;
  while (i < values.length) {
    const text = values[i];
    if (text === '--') {
      i += 1;
      break;
    }
    if (!isOption(text)) break;
    const glued = gluedValue(chdir, text);
    if (glued !== null) dir = glued;
    else if (chdir.includes(text)) dir = { word: words[i + 1] };
    i += wrapperTakesValue(spec.val, text) ? 2 : 1;
  }
  return { end: i + (spec.skip ?? 0), dir };
}

// The root a Bash simple command searches, or null. A leading OMC_ALLOW_ROOT_SEARCH=1 assignment lets this one command run.
// ctx.cwd is the directory the command runs in; a wrapper option that changes it (env -C, sudo -D) moves the command after it.
function commandTarget(words, src, ctx) {
  const values = words.map((word) => wordValue(word, src));
  let allowed = false;
  let here = ctx;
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
      const hits = operands.length === 0 ? [rootAt(here.cwd, here)] : operands.map((arg) => rootAt(pathOf(arg, src, here), here));
      return hits.find(Boolean) ?? null;
    }
    const spec = Object.hasOwn(GIT_WRAPPERS, name) ? GIT_WRAPPERS[name] : null;
    // A wrapper whose options are scanned (su, sg, strace...) is not read here: the command it runs is unknown.
    if (spec === null || spec.scan) return null;
    const wrapped = wrapperEnd(words, values, i, spec, Object.hasOwn(CHDIR_OPTIONS, name) ? CHDIR_OPTIONS[name] : []);
    if (wrapped.dir !== null) here = { ...here, cwd: pathOf(wrapped.dir, src, here) };
    i = wrapped.end;
  }
}

// The directory a cd goes to: the home directory for cd alone, null when it is not known (cd -, a directory that does not exist).
function cdTarget(texts, words, src, ctx) {
  const at = texts.findIndex((text) => !isOption(text) && text !== '--');
  if (at === -1) return ctx.home;
  if (texts[at] === '-') return null;
  const target = pathOf({ word: words[at + 1] }, src, ctx);
  return target === null ? null : realOf(target);
}

// The directory stack holds the directories pushd saved, the last one on top; null when it is not known. A pushd or popd with an
// option that is not modelled (+N, -N) leaves both unknown. popd on an empty stack fails and changes nothing.
const DIRECTORY_INDEX = /^[+-]\d+$/;
function afterDirectoryStack(name, texts, words, src, state, ctx) {
  const { cwd, stack } = state;
  if (texts.some((text) => DIRECTORY_INDEX.test(text))) return { cwd: null, stack: null };
  // -n changes only the stack: pushd -n and popd -n leave the working directory where it is.
  const quiet = texts.includes('-n');
  if (name === 'popd') {
    if (stack === null) return { cwd: quiet ? cwd : null, stack: null };
    if (stack.length === 0) return { cwd, stack };
    return { cwd: quiet ? cwd : stack[stack.length - 1], stack: stack.slice(0, -1) };
  }
  if (quiet) return { cwd, stack: null };
  const at = texts.findIndex((text) => !isOption(text) && text !== '--');
  if (at === -1) {
    // pushd alone swaps the working directory with the top of the stack.
    if (stack === null) return { cwd: null, stack: null };
    if (stack.length === 0) return { cwd, stack };
    return { cwd: stack[stack.length - 1], stack: [...stack.slice(0, -1), cwd] };
  }
  const target = pathOf({ word: words[at + 1] }, src, ctx);
  return { cwd: target === null ? null : realOf(target), stack: stack === null ? null : [...stack, cwd] };
}

// The working directory and directory stack after a simple command: cd, pushd and popd move them, every other command leaves them.
function afterCommand(words, src, state, ctx) {
  const name = commandName(wordValue(words[0], src));
  const texts = words.slice(1).map((word) => wordValue(word, src));
  if (name === 'cd') return { cwd: cdTarget(texts, words, src, ctx), stack: state.stack };
  if (name === 'pushd' || name === 'popd') return afterDirectoryStack(name, texts, words, src, state, ctx);
  return { cwd: state.cwd, stack: state.stack };
}

// The shell state a list runs in: the working directory and the directory stack. line and pipe are the states a background list and
// a pipeline start in; piped is whether the pipeline being read has a |; frames are the states of the open subshells.
const snapshot = (state) => ({ cwd: state.cwd, stack: state.stack });
const restore = (state, saved) => Object.assign(state, { cwd: saved.cwd, stack: saved.stack });

// Judges the simple command that ends a list item, then moves the state for the commands after it.
function finishCommand(words, src, state, ctx) {
  if (words.length === 0) return null;
  const here = { ...ctx, cwd: state.cwd };
  const hit = commandTarget(words, src, here);
  if (hit) return hit;
  restore(state, afterCommand(words, src, state, here));
  return null;
}

// Applies a list operator. ; and a newline end a list item and && and || continue it. & runs the list before it in a child shell, and
// | runs the command before it in one: the directory changes of a child shell end with it. ( opens a subshell and ) ends it.
function applyOperator(op, state) {
  if (op === '(') {
    state.frames.push({ ...snapshot(state), line: state.line, pipe: state.pipe, piped: state.piped });
    state.line = snapshot(state);
    state.pipe = state.line;
    state.piped = false;
    return;
  }
  if (op === ')') {
    // A ) with no open subshell closes a case pattern, which changes nothing.
    const frame = state.frames.pop();
    if (frame) Object.assign(state, frame);
    return;
  }
  if (op === '|' || op === '|&') {
    restore(state, state.pipe);
    state.piped = true;
    return;
  }
  if (state.piped) {
    restore(state, state.pipe);
    state.piped = false;
  }
  if (op === '&') restore(state, state.line);
  if (op === '&&' || op === '||') state.pipe = snapshot(state);
  else state.line = state.pipe = snapshot(state);
}

// The root a substitution in the parts of a word searches, or null. A substitution runs in the directory its command starts in (cwd).
function substitutionTarget(parts, src, cwd, ctx) {
  for (const part of parts) {
    if (part.tokens) {
      const hit = scanTokens(part.tokens, part.kind === 'backtick' ? part.text : src, { ...ctx, cwd });
      if (hit) return hit;
    }
    if (part.parts) {
      const hit = substitutionTarget(part.parts, src, cwd, ctx);
      if (hit) return hit;
    }
  }
  return null;
}

// The root a token list of a Bash text searches, or null. The list runs in order, so a cd or pushd moves the commands after it; a
// redirection's target word is not a command word, but its substitutions run too.
function scanTokens(tokens, src, ctx) {
  const state = { cwd: ctx.cwd, stack: [], line: null, pipe: null, piped: false, frames: [] };
  state.line = snapshot(state);
  state.pipe = state.line;
  let words = [];
  let skipTarget = false;
  for (const token of tokens) {
    if (token.type === 'op') {
      const hit = finishCommand(words, src, state, ctx);
      if (hit) return hit;
      words = [];
      skipTarget = false;
      applyOperator(token.value, state);
    } else if (token.type === 'redir') {
      if (token.target === undefined) {
        skipTarget = true;
      } else {
        const hit = substitutionTarget(token.target.parts, src, state.cwd, ctx);
        if (hit) return hit;
      }
    } else if (token.type === 'word') {
      const hit = substitutionTarget(token.parts, src, state.cwd, ctx);
      if (hit) return hit;
      if (skipTarget) skipTarget = false;
      else words.push(token);
    }
  }
  return finishCommand(words, src, state, ctx);
}

function bashTarget(command, ctx) {
  if (typeof command !== 'string') return null;
  return scanTokens(tokenizeBash(command).tokens, command, ctx);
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
