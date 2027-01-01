// Root search guard (OMC_ROOT_SEARCH_GUARD=1, read by pre-tool-enforcer.mjs). A recursive search of the filesystem root or of the home
// directory walks every file below it and can take hours to days. rootSearchTarget finds such searches in Grep, Glob, Bash and Monitor calls.
// The refusal text is ported from oh-my-pi (packages/coding-agent/src/prompts/tools/root-search-refused.md, MIT); the prefix
// OMC_ALLOW_ROOT_SEARCH=1 of a Bash command replaces its -allow-root flag, which find and rg do not have.
import { lstatSync, readlinkSync, statSync } from 'fs';
import { homedir } from 'os';
import { dirname, isAbsolute, parse, resolve, sep } from 'path';
import { isBroadDirectory } from './broad-directory.mjs';
import { ansiValue, decodedWordValue, tokenizeBash, wordValue } from './shell-parse.mjs';
import { GIT_WRAPPERS, longOption, wrapperTakesValue } from './shell-wrappers.mjs';

const ALLOW_PREFIX = 'OMC_ALLOW_ROOT_SEARCH=1';
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// The characters that make a path segment a glob rather than a name.
const GLOB_CHARACTER = /[*?[\]{}]/;
// A search limited to this many levels or fewer is not recursive in the sense of the guard (find -maxdepth, tree -L, and rg or fd -d).
const SHALLOW_DEPTH = 3;
// Words the shell reads before the command it runs (if, then, do...): the command after them is the one that runs.
const CONTROL_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', '!', '{', '}']);
// Compound commands whose bodies run conditionally (or repeatedly): a cd inside them may not happen, so the incoming cwd stays possible.
const BLOCK_STARTS = new Set(['if', 'while', 'until', 'for', 'case']);
const BLOCK_ENDS = new Set(['fi', 'done', 'esac']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// Options that take the next word as their value in bash and sh, with one or two dashes. Read as a cluster, -rcfile would look like -c.
const LONG_VALUE_SHELL_OPTIONS = new Set(['--rcfile', '--init-file', '-rcfile', '-init-file']);
// Shells whose o and O each take the next word as their value, wherever they stand in an option cluster (-oc pipefail).
const NEXT_WORD_OPTION_SHELLS = new Set(['sh', 'bash', 'dash']);
// Words with no literal text ($X, "$X", ${X}): they may expand to any word, an option included.
const LITERAL_PART_KINDS = new Set(['lit', 'single', 'ansi']);
// These read standard input when they get no path, so a command fed by a pipe does not search the working directory.
const STDIN_SEARCHERS = new Set(['rg', 'ag', 'ack']);
// A short option cluster (-r, -rn, -R) or a long one written with its dashes.
const isShortCluster = (text) => /^-[^-]/.test(text);
const isOption = (text) => text.startsWith('-') && text !== '-';
function isExpansionWord(word) {
  if (word.parts.length === 0) return false;
  return word.parts.every((part) => {
    if (part.kind !== 'double') return !LITERAL_PART_KINDS.has(part.kind);
    return part.parts.length > 0 && part.parts.every((inner) => inner.kind !== 'lit');
  });
}
const commandName = (text) => text.split(/[\\/]/).pop().toLowerCase();
// A tilde prefix the guard cannot resolve (~-, ~user...): rejecting it is safer than reading the literal path.
const unknownTilde = (prefix) => ({ unknownTilde: prefix });
const isUnknownTilde = (value) => value !== null && typeof value === 'object' && typeof value.unknownTilde === 'string';
const HOME_PARAMETER = /^\$\{?HOME\}?$/;

// Join a relative pathname onto a base without normalizing it, so symlink components are followed physically before "..".
function joinPath(base, text) {
  if (text === '') return base;
  return base.endsWith(sep) ? base + text : `${base}${sep}${text}`;
}

// The cwd child processes run in: env -C changes it, while the shell's own cwd stays the expansion context.
function processCwd(ctx) {
  return Object.hasOwn(ctx, 'childCwd') ? ctx.childCwd : ctx.cwd;
}

// Resolve a pathname component by component, following symbolic links before applying ".." (POSIX physical resolution).
// Returns null when any component is missing or links loop.
function physicalPath(path) {
  if (typeof path !== 'string' || path === '') return null;
  if (!isAbsolute(path)) return null;
  let root = parse(path).root;
  const queue = path.slice(root.length).split(/[\\/]+/).filter((part) => part !== '' && part !== '.');
  const parts = [];
  let links = 0;
  while (queue.length > 0) {
    const part = queue.shift();
    if (part === '..') {
      parts.pop();
      continue;
    }
    const candidate = root + parts.concat(part).join(sep);
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) {
      links += 1;
      if (links > 40) return null;
      let target;
      try {
        target = readlinkSync(candidate);
      } catch {
        return null;
      }
      let targetParts;
      if (isAbsolute(target)) {
        root = parse(target).root;
        parts.length = 0;
        targetParts = target.slice(root.length).split(/[\\/]+/).filter((p) => p !== '' && p !== '.');
      } else {
        targetParts = target.split(/[\\/]+/).filter((p) => p !== '' && p !== '.');
      }
      for (let i = targetParts.length - 1; i >= 0; i -= 1) queue.unshift(targetParts[i]);
      continue;
    }
    // A plain component that is not a directory cannot be traversed, even when a later ".." would erase it.
    if (!stat.isDirectory() && queue.length > 0) return null;
    parts.push(part);
  }
  return root + parts.join(sep);
}

function realOf(path) {
  try {
    return physicalPath(path);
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

// The absolute path a text names, or null when the path depends on a variable the guard cannot resolve. A leading ~ means tilde
// expansion when tilde is true (a Bash word that starts with an unquoted ~, and the path fields of the tools): ~ and ~/ name the
// home directory, ~+ names the working directory, and ~- or another alias is refused because its target is unknown.
function absolutePath(text, ctx, tilde) {
  if (tilde && text.startsWith('~')) {
    const slash = text.indexOf('/');
    const prefix = slash === -1 ? text : text.slice(0, slash);
    const rest = slash === -1 ? '' : text.slice(slash + 1);
    if (prefix === '~') return ctx.home === null ? null : joinPath(ctx.home, rest);
    if (prefix === '~+') return ctx.cwd === null ? null : joinPath(ctx.cwd, rest);
    if (prefix === '~-') return typeof ctx.oldpwd === 'string' ? joinPath(ctx.oldpwd, rest) : unknownTilde(prefix);
    return unknownTilde(prefix);
  }
  if (isAbsolute(text)) return text;
  return ctx.cwd === null ? null : joinPath(ctx.cwd, text);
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

// The refusal for a command a $'...' word hides: the guard cannot read the command, its options or its paths, and a recursive
// search of the filesystem root or the home directory must not run on a classification the guard has not made.
function undecodedRefusal() {
  return [
    "Refusing to run this Bash command: a $'...' word holds escapes this guard cannot decode, so the command it runs and the directory it searches are unknown.",
    'Write the command with printable characters instead.',
    `Only when the user explicitly asked for such a command, run it in Bash with the prefix ${ALLOW_PREFIX}.`,
  ].join('\n');
}

function unknownTildeRefusal(prefix) {
  return [
    `Refusing to search the directory \`${prefix}\` names: the shell expands \`${prefix}\` to a directory this guard cannot resolve, and searching it can take hours to days.`,
    'Search the directory you actually need instead: the workspace (omit `path` or pass `.`), the project root, or a specific subdirectory.',
    `Only when the user explicitly asked for such a search, run it in Bash with the prefix ${ALLOW_PREFIX}.`,
  ].join('\n');
}

// { root, reason } when the path (absolute, or null when unknown) is a broad directory, null otherwise.
function rootAt(path, ctx) {
  if (isUnknownTilde(path)) return { root: path.unknownTilde, reason: unknownTildeRefusal(path.unknownTilde) };
  const real = typeof path === 'string' ? realOf(path) : null;
  if (real === null || !isBroadDirectory(real, ctx.home)) return null;
  return { root: real, reason: refusalText(real, ctx.home) };
}

function operandRoot(word, ctx, cwd) {
  for (const path of bashOperands(word, ctx, cwd)) {
    const hit = rootAt(path, ctx);
    if (hit) return hit;
  }
  return null;
}

// The path field of Grep and Glob: the working directory when it is missing.
function searchPath(path, ctx) {
  if (typeof path !== 'string' || path.trim() === '') return processCwd(ctx);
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
  if (isAbsolute(input.pattern) || input.pattern.startsWith('~')) {
    return rootAt(absolutePath(literal || '/', ctx, true), ctx);
  }
  const base = searchPath(input.path, ctx);
  if (typeof base !== 'string') return base === null ? null : rootAt(base, ctx);
  return rootAt(literal === '' ? base : joinPath(base, literal), ctx);
}

// The literal directory a shell word starts from before its first glob segment: /home/u/* gives /home/u, /* gives /, ~/* gives ~.
function globPrefix(text) {
  const segments = text.split('/');
  const kept = [];
  for (const segment of segments) {
    if (GLOB_CHARACTER.test(segment)) break;
    kept.push(segment);
  }
  const prefix = kept.join('/');
  return isAbsolute(text) && prefix === '' ? '/' : prefix;
}

// The text of a Bash word after removing quote and escape syntax, expanding $HOME and ${HOME}, and noting an unquoted glob. null when
// the word holds an expansion the guard cannot name.
function bashWordText(word, ctx) {
  let text = '';
  let glob = false;
  let unknown = false;
  const appendLit = (value, unquoted) => {
    if (!unquoted) {
      text += value;
      return;
    }
    let out = '';
    for (let i = 0; i < value.length; i += 1) {
      const c = value[i];
      if (c === '\\' && i + 1 < value.length) {
        out += value[++i];
        continue;
      }
      if (GLOB_CHARACTER.test(c)) glob = true;
      out += c;
    }
    text += out;
  };
  const appendHome = (value) => {
    if (!HOME_PARAMETER.test(value)) return false;
    if (ctx.home === null) unknown = true;
    else text += ctx.home;
    return true;
  };
  for (const part of word.parts) {
    if (part.kind === 'lit') appendLit(part.text, true);
    else if (part.kind === 'single') text += part.text;
    else if (part.kind === 'ansi') {
      const decoded = part.closed ? ansiValue(part.text) : null;
      if (decoded === null) unknown = true;
      else text += decoded;
    } else if (part.kind === 'double') {
      for (const inner of part.parts) {
        if (inner.kind === 'lit') appendLit(inner.text.replace(/\\([$`"\\\n])/g, '$1'), false);
        else if (inner.kind === 'param') {
          if (!appendHome(inner.text)) unknown = true;
        } else unknown = true;
      }
    } else if (part.kind === 'param') {
      if (!appendHome(part.text)) unknown = true;
    } else unknown = true;
    if (unknown) return null;
  }
  return { text, glob, tilde: word.parts[0]?.kind === 'lit' && word.parts[0].text.startsWith('~') };
}

// The comma-separated alternatives of a simple unquoted Bash brace expansion, with the word's quotes/parameters already
// expanded. null when the word has no brace expansion or holds an expansion the guard cannot resolve.
function braceExpansionTexts(word, ctx) {
  const chars = [];
  const append = (value, active) => {
    for (const c of value) chars.push({ c, active });
  };
  for (const part of word.parts) {
    if (part.kind === 'lit') {
      for (let i = 0; i < part.text.length; i += 1) {
        const c = part.text[i];
        if (c === '\\' && i + 1 < part.text.length) {
          i += 1;
          chars.push({ c: part.text[i], active: false });
        } else {
          chars.push({ c, active: true });
        }
      }
    } else if (part.kind === 'single') {
      append(part.text, false);
    } else if (part.kind === 'ansi') {
      const decoded = part.closed ? ansiValue(part.text) : null;
      if (decoded === null) return null;
      append(decoded, false);
    } else if (part.kind === 'double') {
      for (const inner of part.parts) {
        if (inner.kind === 'lit') append(inner.text.replace(/\\([$`"\\\n])/g, '$1'), false);
        else if (inner.kind === 'param') {
          if (!HOME_PARAMETER.test(inner.text) || ctx.home === null) return null;
          append(ctx.home, false);
        } else return null;
      }
    } else if (part.kind === 'param') {
      if (!HOME_PARAMETER.test(part.text) || ctx.home === null) return null;
      append(ctx.home, false);
    } else return null;
  }
  const expand = (list) => {
    for (let i = 0; i < list.length; i += 1) {
      if (!list[i].active || list[i].c !== '{') continue;
      let depth = 0;
      let close = -1;
      const commas = [];
      for (let j = i; j < list.length; j += 1) {
        if (!list[j].active) continue;
        if (list[j].c === '{') depth += 1;
        else if (list[j].c === '}') {
          depth -= 1;
          if (depth === 0) {
            close = j;
            break;
          }
        } else if (list[j].c === ',' && depth === 1) commas.push(j);
      }
      if (close === -1 || commas.length === 0) continue;
      const alternatives = [];
      let start = i + 1;
      for (const comma of commas) {
        alternatives.push(list.slice(start, comma));
        start = comma + 1;
      }
      alternatives.push(list.slice(start, close));
      const out = [];
      for (const alt of alternatives) {
        const combined = list.slice(0, i).concat(alt, list.slice(close + 1));
        const nested = expand(combined);
        if (nested === null) out.push(combined.map((entry) => entry.c).join(''));
        else out.push(...nested);
      }
      return out;
    }
    return null;
  };
  return expand(chars);
}

// The path a Bash word names. A word the shell expands is known only as $HOME or ${HOME}; any other expansion is unknown. A word
// with an unquoted glob is judged by the directory its expansion starts in, so ~/* and /* are broad directories too. Relative
// paths resolve against cwd (the hook working directory, or fd's --base-directory); tilde expansion still uses the shell's.
function bashOperand(word, ctx, cwd = processCwd(ctx)) {
  const expanded = bashWordText(word, ctx);
  if (expanded === null) return null;
  const text = expanded.glob ? globPrefix(expanded.text) : expanded.text;
  if (expanded.tilde) return absolutePath(text, ctx, true);
  if (isAbsolute(text)) return text;
  if (cwd === null) return null;
  if (isUnknownTilde(cwd)) return cwd;
  return joinPath(cwd, text);
}

// Every path a Bash word names after literal brace expansion.
function bashOperands(word, ctx, cwd = processCwd(ctx)) {
  const expanded = braceExpansionTexts(word, ctx);
  if (expanded === null) return [bashOperand(word, ctx, cwd)];
  return expanded.map((text) => {
    const resolved = GLOB_CHARACTER.test(text) ? globPrefix(text) : text;
    if (resolved.startsWith('~')) return absolutePath(resolved, ctx, true);
    if (isAbsolute(resolved)) return resolved;
    if (cwd === null) return null;
    if (isUnknownTilde(cwd)) return cwd;
    return joinPath(cwd, resolved);
  });
}

// The root a substitution in parts runs, in the scope of the command that holds it: a cd in the enclosing command list is inherited
// and command substitutions inherit the shell's stdin.
function partsTarget(parts, src, ctx, heredocs, inheritedStdin = false, shellOptions = {}) {
  for (const part of parts ?? []) {
    if (part.tokens) {
      const source = part.kind === 'backtick' ? part.text : src;
      const childHeredocs = part.kind === 'backtick' ? (part.heredocs ?? []) : heredocs;
      const partStdin = part.kind === 'procsub' && part.op === '>(' ? true : inheritedStdin;
      const hit = bashList(part.tokens, source, ctx, childHeredocs, partStdin, shellOptions);
      if (hit) return hit;
    } else if (part.heredocs) {
      const source = part.kind === 'backtick' ? part.text : src;
      for (const doc of part.heredocs) {
        if (doc.parts) {
          const hit = partsTarget(doc.parts, source, ctx, heredocs, inheritedStdin, shellOptions);
          if (hit) return hit;
        }
      }
    }
    if (part.parts) {
      const hit = partsTarget(part.parts, src, ctx, heredocs, inheritedStdin, shellOptions);
      if (hit) return hit;
    }
  }
  return null;
}

function isSelfStdinPath(path) {
  const normalized = resolve(path);
  return (
    normalized === '/dev/stdin' || normalized === '/dev/fd/0' ||
    normalized === '/proc/self/fd/0' || normalized === '/proc/thread-self/fd/0'
  );
}

// Apply one redirection to the accumulated stdin state. The supplied value tracks the shell stdin before any fd-0
// redirection, then each fd-0 redirection updates it in order.
function applyStdinRedirection(state, token, target, src, ctx) {
  if (token.type !== 'redir') return;
  if (!(token.fd === null || token.fd === undefined || token.fd === '0')) return;
  if (token.value === '<<' || token.value === '<<-' || token.value === '<<<') {
    state.seen = true;
    state.supplied = true;
    return;
  }
  if (token.value === '<&') {
    const targetText = target ? wordValue(target, src) : null;
    if (targetText === '0') return;
    state.seen = true;
    state.supplied = false;
    return;
  }
  if (token.value === '>&' && token.fd === '0') {
    state.seen = true;
    state.supplied = false;
    return;
  }
  if ((token.value === '>' || token.value === '>>' || token.value === '>|') && token.fd === '0') {
    state.seen = true;
    state.supplied = false;
    return;
  }
  if (token.value !== '<' && token.value !== '<>') return;
  state.seen = true;
  if (target?.parts?.some((part) => part.kind === 'procsub' && part.op === '<(')) {
    state.supplied = true;
    return;
  }
  const path = target ? bashOperand(target, ctx) : null;
  if (typeof path !== 'string') {
    state.supplied = false;
    return;
  }
  if (isSelfStdinPath(path)) return;
  let stat;
  try {
    stat = statSync(realOf(path) ?? path);
  } catch {
    // The shell redirection would fail, so the search never runs.
    state.supplied = true;
    return;
  }
  state.supplied = stat.isFile() || stat.isFIFO() || stat.isSocket();
}

// Whether the command's effective stdin redirection supplies input to search. A here-string or here-document does; a file
// redirection does unless its target is a non-regular file (such as /dev/null), where rg/ag/ack fall back to searching the
// working directory.
function stdinRedirection(tokens, src, ctx, shellStdin = false) {
  const state = { seen: false, supplied: shellStdin };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== 'redir') continue;
    const target = token.target ?? (tokens[i + 1]?.type === 'word' ? tokens[i + 1] : null);
    applyStdinRedirection(state, token, target, src, ctx);
  }
  return state.seen ? state.supplied : null;
}

// Whether a redirection fails before the command (such as cd) can run. Input files must exist; output parents must exist and
// the output cannot be an existing directory.
function redirectionFailure(tokens, src, ctx, noclobber = false) {
  let unknown = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== 'redir') continue;
    if (token.value === '<&' || token.value === '>&') {
      const target = token.target ?? (tokens[i + 1]?.type === 'word' ? tokens[i + 1] : null);
      const targetText = target ? wordValue(target, src) : null;
      if (targetText === '-' || targetText === '0' || targetText === '1' || targetText === '2') continue;
      unknown = true;
      continue;
    }
    if (
      token.value !== '<' && token.value !== '<>' && token.value !== '>' && token.value !== '>>' && token.value !== '>|' &&
      token.value !== '&>' && token.value !== '&>>'
    ) continue;
    const target = token.target ?? (tokens[i + 1]?.type === 'word' ? tokens[i + 1] : null);
    if (target === null) continue;
    const path = bashOperand(target, ctx);
    if (typeof path !== 'string') {
      unknown = true;
      continue;
    }
    const resolved = realOf(path) ?? path;
    if (token.value === '<') {
      try {
        statSync(resolved);
      } catch {
        return 'failed';
      }
      continue;
    }
    let stat = null;
    try {
      stat = statSync(resolved);
    } catch {
      // A missing output file is created if its parent directory exists.
    }
    if (stat?.isDirectory()) return 'failed';
    // noclobber refuses to overwrite an existing regular file; a device such as /dev/null is not protected.
    if (noclobber && stat !== null && stat.isFile() && (token.value === '>' || token.value === '&>')) {
      // A conditional setter may or may not have turned noclobber on: both outcomes are possible.
      return noclobber === 'maybe' ? 'unknown' : 'failed';
    }
    try {
      if (!statSync(dirname(resolved)).isDirectory()) return 'failed';
    } catch {
      return 'failed';
    }
  }
  return unknown ? 'unknown' : null;
}

// The word an executing `command`/`builtin` prefix runs (after assignments and control words), or -1 for a query or invalid form
// that runs nothing. The set, exec and cd builtins all read through it.
function executingCommandIndex(words, src) {
  let i = 0;
  while (i < words.length) {
    const text = wordValue(words[i], src);
    if (text === 'time') {
      i += 1;
      while (i < words.length && wordValue(words[i], src) === '-p') i += 1;
      if (i < words.length && wordValue(words[i], src) === '--') i += 1;
      continue;
    }
    if (ASSIGNMENT.test(text) || CONTROL_WORDS.has(text)) {
      i += 1;
      continue;
    }
    if (text !== 'command' && text !== 'builtin') return i;
    let j = i + 1;
    let query = false;
    let invalid = false;
    while (j < words.length) {
      const option = wordValue(words[j], src);
      if (option === '--') {
        j += 1;
        break;
      }
      if (!isOption(option)) break;
      if (text === 'builtin' || option.startsWith('--')) {
        invalid = true;
        break;
      }
      for (const letter of option.slice(1)) {
        if (letter === 'v' || letter === 'V') query = true;
        else if (letter !== 'p') {
          invalid = true;
          break;
        }
      }
      if (invalid) break;
      j += 1;
    }
    if (query || invalid) return -1;
    i = j;
  }
  return i;
}

function setNoclobberState(words, src) {
  // Only the set builtin changes options: SET or ./set are different (or missing) commands.
  const i = executingCommandIndex(words, src);
  if (i < 0 || i >= words.length || wordValue(words[i], src) !== 'set') return undefined;
  let state;
  for (let j = i + 1; j < words.length; j += 1) {
    const arg = wordValue(words[j], src);
    if (arg === '--' || arg === '-') break;
    if (!arg.startsWith('-') && !arg.startsWith('+')) break;
    if (arg === '-o' || arg === '+o') {
      if (words[j + 1] && wordValue(words[j + 1], src) === 'noclobber') {
        state = arg === '-o';
        j += 1;
      }
      continue;
    }
    if (arg.length > 1 && (arg[0] === '-' || arg[0] === '+')) {
      const sign = arg[0];
      for (const letter of arg.slice(1)) {
        if (letter === 'C') state = sign === '-';
        else if (letter === 'o') {
          if (words[j + 1] && wordValue(words[j + 1], src) === 'noclobber') {
            state = sign === '-';
            j += 1;
          }
          break;
        }
      }
    }
  }
  return state;
}

// The physical option (set -P, set -o physical) after this command: true when set, false when unset, undefined when the command does
// not change it. Like noclobber, the state only changes when the command certainly runs.
function setPhysicalState(words, src) {
  // Only the set builtin changes options: SET or ./set are different (or missing) commands.
  const i = executingCommandIndex(words, src);
  if (i < 0 || i >= words.length || wordValue(words[i], src) !== 'set') return undefined;
  let state;
  for (let j = i + 1; j < words.length; j += 1) {
    const arg = wordValue(words[j], src);
    if (arg === '--' || arg === '-') break;
    if (!arg.startsWith('-') && !arg.startsWith('+')) break;
    if (arg === '-o' || arg === '+o') {
      if (words[j + 1] && wordValue(words[j + 1], src) === 'physical') {
        state = arg === '-o';
        j += 1;
      }
      continue;
    }
    if (arg.length > 1 && (arg[0] === '-' || arg[0] === '+')) {
      const sign = arg[0];
      for (const letter of arg.slice(1)) {
        if (letter === 'P') state = sign === '-';
        else if (letter === 'o') {
          if (words[j + 1] && wordValue(words[j + 1], src) === 'physical') {
            state = sign === '-';
            j += 1;
          }
          break;
        }
      }
    }
  }
  return state;
}

// Whether a command is redirection-only exec (`exec < file`, `exec -c < file`), which changes the current shell's stdin for later commands.
function redirectionOnlyExec(words, src) {
  let i = executingCommandIndex(words, src);
  if (i < 0 || i >= words.length || wordValue(words[i], src) !== 'exec') return false;
  i += 1;
  while (i < words.length) {
    const text = wordValue(words[i], src);
    if (text === '--') {
      i += 1;
      break;
    }
    if (!isOption(text) || text === '-') break;
    if (text.startsWith('--')) return false;
    let consumesNext = false;
    let invalid = false;
    for (let k = 1; k < text.length; k += 1) {
      const letter = text[k];
      if (letter === 'c' || letter === 'l') continue;
      if (letter === 'a') {
        if (k === text.length - 1) consumesNext = true;
        break;
      }
      invalid = true;
      break;
    }
    if (invalid) return false;
    i += consumesNext ? 2 : 1;
  }
  return i === words.length;
}

// The root a token list searches, following cd between simple commands and substitutions in the scope they run in. heredocs:
// the here-documents of this text, matched to their redirection tokens so unquoted body expansions run in the command's scope.
// A conditional cd keeps the incoming working directory as a possible scope; subshells, pipelines, async lists and function
// declaration bodies do not leak their directory changes to the parent.
function bashList(tokens, src, ctx, heredocs = [], inheritedStdin = false, shellOptions = {}) {
  let scopes = [ctx];
  let listScopes = scopes;
  let piped = false;
  let execStdin = null;
  let pipelineStage = false;
  let conditionalNext = false;
  let blockDepth = 0;
  // Shell options start from the invoking shell: a command substitution shares them and an explicitly launched bash takes its
  // invocation flags (-C, -P, -o noclobber, -o physical).
  let noclobber = shellOptions.noclobber ?? false;
  let physical = shellOptions.physical ?? false;
  let commandTokens = [];
  let pendingFunctionBody = false;
  const scopeStack = [];
  const functionStack = [];
  const groupPipes = [];
  const braceStack = [];
  const blockStack = [];
  const currentShellStdin = () => {
    if (blockStack.length > 0 && groupPipes.length === blockStack[blockStack.length - 1].groupDepth) {
      return blockStack[blockStack.length - 1].stdin;
    }
    if (groupPipes.length > 0) return groupPipes[groupPipes.length - 1].stdin;
    if (blockStack.length > 0) return blockStack[blockStack.length - 1].stdin;
    return execStdin !== null ? execStdin : inheritedStdin;
  };
  const captureStdinState = () => {
    const entry = groupPipes.length > 0 ? groupPipes[groupPipes.length - 1] : null;
    return { execStdin, entry, stdin: entry?.stdin, exec: entry?.exec };
  };
  const restoreStdinState = (state) => {
    execStdin = state.execStdin;
    if (state.entry !== null) {
      state.entry.stdin = state.stdin;
      state.entry.exec = state.exec;
    }
  };
  let listStdin = captureStdinState();
  const sameScope = (a, b) => a.cwd === b.cwd && a.oldpwd === b.oldpwd;
  const addScope = (list, scope) => {
    if (!list.some((existing) => sameScope(existing, scope))) list.push(scope);
  };
  const flush = (pipeNext = false, background = false) => {
    const tokensInCommand = commandTokens;
    commandTokens = [];
    if (tokensInCommand.length === 0) return null;
    const words = [];
    let skipTarget = false;
    for (const token of tokensInCommand) {
      if (token.type === 'redir') {
        if (token.target === undefined) skipTarget = true;
      } else if (token.type === 'word') {
        if (skipTarget) skipTarget = false;
        else words.push(token);
      }
    }
    const leading = [];
    for (const word of words) {
      const text = wordValue(word, src);
      if (BLOCK_STARTS.has(text) || BLOCK_ENDS.has(text) || CONTROL_WORDS.has(text) || text === 'then' || text === 'else' || text === 'elif' || text === 'do' || text === 'in') {
        leading.push(text);
      } else {
        break;
      }
    }
    for (const text of leading) if (BLOCK_STARTS.has(text)) blockDepth += 1;
    const conditional = conditionalNext || blockDepth > 0 || braceStack.some((frame) => frame.conditional);
    const redirOnlyExec = redirectionOnlyExec(words, src);
    const execBaseStdin = currentShellStdin();
    const backgroundCommand = background || blockStack.some((entry) => entry.background);
    const shellStdin = piped ? true : background ? false : currentShellStdin();
    let execStdinResult = null;
    let execStdinChanged = false;
    let execStdinUncertain = conditional;
    let execStdinFailed = false;
    for (const scope of scopes) {
      const stdinState = { seen: false, supplied: shellStdin };
      let skipTargetWord = false;
      let pendingRedir = null;
      for (let index = 0; index < tokensInCommand.length; index += 1) {
        const token = tokensInCommand[index];
        if (token.type === 'word') {
          if (skipTargetWord) {
            skipTargetWord = false;
            const hit = partsTarget(token.parts, src, scope, heredocs, stdinState.supplied, { noclobber, physical });
            if (hit) return hit;
            if (pendingRedir !== null) {
              applyStdinRedirection(stdinState, pendingRedir, token, src, scope);
              pendingRedir = null;
            }
          } else {
            const hit = partsTarget(token.parts, src, scope, heredocs, shellStdin, { noclobber, physical });
            if (hit) return hit;
          }
        } else if (token.type === 'redir') {
          if (token.target) {
            const hit = partsTarget(token.target.parts, src, scope, heredocs, stdinState.supplied, { noclobber, physical });
            if (hit) return hit;
          }
          for (const doc of heredocs) {
            if (doc.redirStart === token.start && doc.parts) {
              const hit = partsTarget(doc.parts, src, scope, heredocs, stdinState.supplied, { noclobber, physical });
              if (hit) return hit;
            }
          }
          if (token.target) {
            applyStdinRedirection(stdinState, token, token.target, src, scope);
          } else if (tokensInCommand[index + 1]?.type === 'word') {
            skipTargetWord = true;
            pendingRedir = token;
          } else {
            applyStdinRedirection(stdinState, token, null, src, scope);
          }
        }
      }
      const redirected = stdinState.seen ? stdinState.supplied : null;
      const stdinInput = redirected === null ? shellStdin : redirected;
      const hit = commandTarget(words, src, scope, stdinInput, { noclobber, physical });
      if (hit) return hit;
      if (redirOnlyExec) {
        const redirection = redirectionFailure(tokensInCommand, src, scope, noclobber);
        if (redirection === 'failed') {
          execStdinFailed = true;
        } else if (redirected !== null) {
          execStdinChanged = true;
          execStdinResult = execStdinResult === null ? redirected : execStdinResult && redirected;
          if (redirection === 'unknown') execStdinUncertain = true;
        }
      }
    }
    if (redirOnlyExec && !pipelineStage && !pipeNext && !backgroundCommand && execStdinChanged) {
      const uncertain = execStdinUncertain || execStdinFailed;
      const nextStdin = uncertain ? execStdinResult && execBaseStdin : execStdinResult;
      // The frame currentShellStdin() reads governs: a block body (if, for, while, case) runs in the current shell, so a
      // redirection-only exec there changes the stdin of the commands that follow it in the same body.
      const block = blockStack.length > 0 && groupPipes.length === blockStack[blockStack.length - 1].groupDepth
        ? blockStack[blockStack.length - 1] : null;
      if (block !== null) {
        block.stdin = nextStdin;
      } else if (groupPipes.length > 0) {
        const entry = groupPipes[groupPipes.length - 1];
        entry.stdin = nextStdin;
        entry.exec = nextStdin;
      } else {
        execStdin = nextStdin;
      }
    }
    // A set builtin whose redirections definitely fail never runs, so it leaves the shell options as they were; a redirection the
    // guard cannot judge leaves the old and the new option value both possible.
    let setterFailed = false;
    let setterUncertain = conditional;
    // A pipeline runs each command in its own subshell: its cd does not change the directory of later commands.
    if (!pipelineStage && !pipeNext) {
      const nextScopes = [];
      for (const scope of scopes) {
        const redirection = redirectionFailure(tokensInCommand, src, scope, noclobber);
        if (redirection === 'failed') setterFailed = true;
        else if (redirection === 'unknown') setterUncertain = true;
        const next = redirection === 'failed' ? undefined : afterCd(words, src, scope, physical);
        if (next === undefined) addScope(nextScopes, scope);
        else if (Array.isArray(next)) {
          // An option that may or may not be set gives more than one possible directory; every one stays possible.
          if (conditional || redirection === 'unknown') addScope(nextScopes, scope);
          for (const option of next) addScope(nextScopes, option);
        } else {
          const nextScope = next.ambiguous ? next.scope : next;
          if (conditional || redirection === 'unknown' || next.ambiguous) addScope(nextScopes, scope);
          addScope(nextScopes, nextScope);
        }
      }
      scopes = nextScopes;
    }
    for (const text of leading) if (BLOCK_ENDS.has(text)) blockDepth = Math.max(0, blockDepth - 1);
    // A conditional or uncertain setter (true && set -C) may or may not run: the old and the new option value both stay possible.
    const settersMayRun = !pipelineStage && !pipeNext && !backgroundCommand && !setterFailed;
    const noclobberState = settersMayRun ? setNoclobberState(words, src) : undefined;
    if (noclobberState !== undefined) noclobber = setterUncertain && noclobberState !== noclobber ? 'maybe' : noclobberState;
    const physicalState = settersMayRun ? setPhysicalState(words, src) : undefined;
    if (physicalState !== undefined) physical = setterUncertain && physicalState !== physical ? 'maybe' : physicalState;
    return null;
  };
  const skipNewlines = (from) => {
    let j = from;
    while (tokens[j]?.type === 'op' && tokens[j].value === '\n') j += 1;
    return j;
  };
  const findGroupClose = (openIndex, kind) => {
    let depth = kind === 'brace' ? 1 : 0;
    let commandStart = true;
    let skipTarget = false;
    // A ) that ends a case pattern is not a subshell delimiter; true while the next pattern is expected.
    const casePatterns = [];
    const start = kind === 'brace' ? openIndex + 1 : openIndex;
    for (let j = start; j < tokens.length; j += 1) {
      const part = tokens[j];
      if (kind === 'paren') {
        if (part.type === 'op') {
          commandStart = true;
          skipTarget = false;
          if (part.value === '(') depth += 1;
          else if (part.value === ')') {
            if (casePatterns.length > 0 && casePatterns[casePatterns.length - 1]) casePatterns[casePatterns.length - 1] = false;
            else {
              depth -= 1;
              if (depth === 0) return j;
            }
          } else if ((part.value === ';;' || part.value === ';&' || part.value === ';;&') && casePatterns.length > 0) {
            casePatterns[casePatterns.length - 1] = true;
          }
          continue;
        }
        if (part.type === 'redir') {
          skipTarget = part.target === undefined;
          continue;
        }
        if (part.type !== 'word') continue;
        if (skipTarget) {
          skipTarget = false;
          continue;
        }
        const text = wordValue(part, src);
        if (commandStart) {
          if (text === 'case') casePatterns.push(true);
          else if (text === 'esac') {
            if (casePatterns.length > 0) casePatterns.pop();
          } else if (!CONTROL_WORDS.has(text) && text !== 'then' && text !== 'else' && text !== 'elif' && text !== 'do' && text !== 'in') {
            commandStart = false;
          }
        }
        continue;
      }
      if (part.type === 'op') {
        commandStart = true;
        skipTarget = false;
        continue;
      }
      if (part.type === 'redir') {
        skipTarget = part.target === undefined;
        continue;
      }
      if (part.type !== 'word') continue;
      if (skipTarget) {
        skipTarget = false;
        continue;
      }
      const raw = src.slice(part.start, part.end);
      const text = wordValue(part, src);
      if (raw === '{') {
        if (commandStart) depth += 1;
        continue;
      }
      if (raw === '}') {
        if (commandStart) {
          depth -= 1;
          if (depth === 0) return j;
          commandStart = false;
        }
        continue;
      }
      if (commandStart) {
        if (
          CONTROL_WORDS.has(text) || text === '!' || text === 'then' || text === 'else' || text === 'elif' ||
          text === 'do' || text === 'in' || text === 'time'
        ) continue;
        commandStart = false;
      }
    }
    return -1;
  };
  const findBlockEnd = (startIndex, startText) => {
    const expected = startText === 'if' ? 'fi' : startText === 'case' ? 'esac' : 'done';
    const stack = [expected];
    let commandStart = true;
    let skipTarget = false;
    for (let j = startIndex + 1; j < tokens.length; j += 1) {
      const part = tokens[j];
      if (part.type === 'op') {
        commandStart = true;
        skipTarget = false;
        continue;
      }
      if (part.type === 'redir') {
        skipTarget = part.target === undefined;
        continue;
      }
      if (part.type !== 'word') continue;
      if (skipTarget) {
        skipTarget = false;
        continue;
      }
      const text = wordValue(part, src);
      if (commandStart) {
        if (BLOCK_STARTS.has(text)) {
          stack.push(text === 'if' ? 'fi' : text === 'case' ? 'esac' : 'done');
          continue;
        }
        if (BLOCK_ENDS.has(text)) {
          if (text === stack[stack.length - 1]) {
            stack.pop();
            if (stack.length === 0) return j;
          }
          continue;
        }
        if (
          CONTROL_WORDS.has(text) || text === 'then' || text === 'else' || text === 'elif' ||
          text === 'do' || text === 'in' || text === 'time'
        ) continue;
        commandStart = false;
      }
    }
    return -1;
  };
  const skipRedirections = (from) => {
    let j = from;
    while (tokens[j]?.type === 'redir') {
      const part = tokens[j];
      j += 1;
      if (part.target === undefined && tokens[j]?.type === 'word') j += 1;
    }
    return j;
  };
  const trailingGroupRedir = (closeIndex) => {
    if (closeIndex === -1) return [];
    const end = skipRedirections(closeIndex + 1);
    return tokens.slice(closeIndex + 1, end);
  };
  const groupRedirValue = (redirTokens, shellStdin = false) => {
    if (redirTokens.length === 0) return null;
    const results = scopes.map((scope) => stdinRedirection(redirTokens, src, scope, shellStdin)).filter((value) => value !== null);
    return results.length === 0 ? null : results.every(Boolean);
  };
  const openGroup = (redir, background = false) => {
    const stdin = redir !== null ? redir : piped ? true : background ? false : currentShellStdin();
    const entry = { stdin, exec: null };
    groupPipes.push(entry);
    return entry;
  };
  const listIsBackground = (fromIndex) => {
    let parens = 0;
    let braces = 0;
    let commandStart = true;
    let skipTarget = false;
    for (let j = fromIndex; j < tokens.length; j += 1) {
      const part = tokens[j];
      if (part.type === 'op') {
        commandStart = true;
        skipTarget = false;
        if (part.value === '(') {
          parens += 1;
        } else if (part.value === ')') {
          if (parens === 0) return false;
          parens -= 1;
        } else if (part.value === '|' || part.value === '|&' || part.value === '&&' || part.value === '||') {
          continue;
        } else if (parens === 0 && braces === 0) {
          return part.value === '&';
        }
      } else if (part.type === 'redir') {
        skipTarget = part.target === undefined;
      } else if (part.type === 'word') {
        if (skipTarget) {
          skipTarget = false;
          continue;
        }
        const raw = src.slice(part.start, part.end);
        const text = wordValue(part, src);
        if (raw === '{' && commandStart) {
          braces += 1;
          continue;
        }
        if (raw === '}' && commandStart) {
          if (braces === 0) return false;
          braces -= 1;
          continue;
        }
        if (commandStart) {
          if (
            CONTROL_WORDS.has(text) || text === '!' || text === 'then' || text === 'else' || text === 'elif' ||
            text === 'do' || text === 'in' || text === 'time'
          ) continue;
          commandStart = false;
        }
      }
    }
    return false;
  };
  const backgroundContinuation = (closeIndex) => {
    let next = skipNewlines(skipRedirections(closeIndex + 1));
    const part = tokens[next];
    if (part?.type !== 'op') return false;
    if (part.value === '&') return true;
    if (part.value === '|' || part.value === '|&' || part.value === '&&' || part.value === '||') return listIsBackground(next);
    return false;
  };
  const analyzeRedirections = (redirTokens, entryScopes, baseStdin) => {
    for (const scope of entryScopes) {
      const stdinState = { seen: false, supplied: baseStdin };
      let skipTargetWord = false;
      let pendingRedir = null;
      for (let ri = 0; ri < redirTokens.length; ri += 1) {
        const redirToken = redirTokens[ri];
        if (redirToken.type === 'word') {
          if (skipTargetWord) {
            skipTargetWord = false;
            const hit = partsTarget(redirToken.parts, src, scope, heredocs, stdinState.supplied, { noclobber, physical });
            if (hit) return hit;
            if (pendingRedir !== null) {
              applyStdinRedirection(stdinState, pendingRedir, redirToken, src, scope);
              pendingRedir = null;
            }
          } else {
            const hit = partsTarget(redirToken.parts, src, scope, heredocs, stdinState.supplied, { noclobber, physical });
            if (hit) return hit;
          }
        } else if (redirToken.type === 'redir') {
          if (redirToken.target) {
            const hit = partsTarget(redirToken.target.parts, src, scope, heredocs, stdinState.supplied, { noclobber, physical });
            if (hit) return hit;
          }
          for (const doc of heredocs) {
            if (doc.redirStart === redirToken.start && doc.parts) {
              const hit = partsTarget(doc.parts, src, scope, heredocs, stdinState.supplied, { noclobber, physical });
              if (hit) return hit;
            }
          }
          if (redirToken.target) {
            applyStdinRedirection(stdinState, redirToken, redirToken.target, src, scope);
          } else if (redirTokens[ri + 1]?.type === 'word') {
            skipTargetWord = true;
            pendingRedir = redirToken;
          } else {
            applyStdinRedirection(stdinState, redirToken, null, src, scope);
          }
        }
      }
    }
    return null;
  };
  for (let ti = 0; ti < tokens.length; ti += 1) {
    const token = tokens[ti];
    if (token.type === 'op') {
      if (token.value === '(') {
        const hit = flush(false);
        if (hit) return hit;
        const closeIndex = findGroupClose(ti, 'paren');
        const backgroundAfter = backgroundContinuation(closeIndex);
        const groupStdin = piped ? true : backgroundAfter ? false : currentShellStdin();
        const redir = groupRedirValue(trailingGroupRedir(closeIndex), groupStdin);
        openGroup(redir, backgroundAfter);
        listStdin = captureStdinState();
        scopeStack.push({ scopes, blockDepth, listScopes, execStdin, noclobber, physical });
        listScopes = scopes;
        // Inside a subshell, commands run sequentially; a pipeline stage's subshell tracks its own cd.
        pipelineStage = false;
        piped = false;
      } else if (token.value === ')') {
        const caseFrame = blockStack.length > 0 && blockStack[blockStack.length - 1].end === 'esac' && blockStack[blockStack.length - 1].pattern
          ? blockStack[blockStack.length - 1] : null;
        if (caseFrame !== null) {
          // This ) ends a case pattern, not the enclosing subshell or command list.
          caseFrame.pattern = false;
          commandTokens = [];
          conditionalNext = false;
          piped = false;
          pipelineStage = false;
          listScopes = scopes;
          listStdin = captureStdinState();
          continue;
        }
        const hit = flush(false);
        if (hit) return hit;
        groupPipes.pop();
        const saved = scopeStack.pop();
        if (saved !== undefined) {
          scopes = saved.scopes;
          blockDepth = saved.blockDepth;
          listScopes = saved.listScopes;
          execStdin = saved.execStdin;
          noclobber = saved.noclobber;
          physical = saved.physical;
        }
        piped = false;
        pipelineStage = false;
        conditionalNext = false;
      } else if (token.value === ';;' || token.value === ';&' || token.value === ';;&') {
        const hit = flush(false);
        if (hit) return hit;
        const caseFrame = blockStack.length > 0 && blockStack[blockStack.length - 1].end === 'esac'
          ? blockStack[blockStack.length - 1] : null;
        if (caseFrame !== null) caseFrame.pattern = true;
        listScopes = scopes;
        listStdin = captureStdinState();
        conditionalNext = false;
        piped = false;
        pipelineStage = false;
      } else {
        const pipe = token.value === '|' || token.value === '|&';
        const continuesList = pipe || token.value === '&&' || token.value === '||';
        const background = token.value === '&' || (continuesList && listIsBackground(ti));
        const hit = flush(pipe, background);
        if (hit) return hit;
        piped = pipe;
        pipelineStage = pipe;
        conditionalNext = token.value === '&&' || token.value === '||';
        if (token.value === '&') {
          // An asynchronous AND-OR list runs in a subshell: its cd and stdin changes do not affect the parent.
          scopes = listScopes;
          listScopes = scopes;
          restoreStdinState(listStdin);
          listStdin = captureStdinState();
        } else if (token.value === ';' || token.value === '\n') {
          listScopes = scopes;
          listStdin = captureStdinState();
        }
      }
    } else if (token.type === 'word') {
      const text = wordValue(token, src);
      const raw = src.slice(token.start, token.end);
      const syntacticBrace = raw === '{' || raw === '}';
      const atStart = commandTokens.every((part) => part.type === 'word' && CONTROL_WORDS.has(wordValue(part, src)));
      if (atStart && BLOCK_STARTS.has(text)) {
        const endIndex = findBlockEnd(ti, text);
        const inherited = blockStack.some((entry) => entry.background);
        const background = inherited || (endIndex !== -1 && backgroundContinuation(endIndex));
        const baseStdin = piped ? true : background ? false : currentShellStdin();
        const redirTokens = endIndex !== -1 ? trailingGroupRedir(endIndex) : [];
        const redirHit = analyzeRedirections(redirTokens, scopes, baseStdin);
        if (redirHit) return redirHit;
        const redirValue = redirTokens.length > 0 ? groupRedirValue(redirTokens, baseStdin) : null;
        blockStack.push({
          end: text === 'if' ? 'fi' : text === 'case' ? 'esac' : 'done',
          background,
          stdin: redirValue === null ? baseStdin : redirValue,
          entryStdin: baseStdin,
          redirected: redirValue !== null,
          pattern: text === 'case',
          groupDepth: groupPipes.length,
        });
      } else if (atStart && BLOCK_ENDS.has(text) && blockStack.length > 0 && blockStack[blockStack.length - 1].end === text) {
        // A redirection-only exec in the body may have replaced the shell's stdin, and the body may also not have run: the
        // file-backed classification survives only when the incoming and the body's stdin are both a regular file. A block with
        // its own trailing redirection only borrows stdin, so its incoming stdin is restored afterwards.
        const block = blockStack.pop();
        const mergedStdin = block.redirected ? block.entryStdin : block.entryStdin && block.stdin;
        const parent = blockStack.length > 0 && groupPipes.length === blockStack[blockStack.length - 1].groupDepth
          ? blockStack[blockStack.length - 1] : null;
        if (parent !== null) {
          parent.stdin = mergedStdin;
        } else if (groupPipes.length > 0) {
          const entry = groupPipes[groupPipes.length - 1];
          entry.stdin = mergedStdin;
          entry.exec = mergedStdin;
        } else if (!block.background) {
          execStdin = mergedStdin;
        }
        const redirEnd = skipRedirections(ti + 1);
        ti = redirEnd - 1;
      }
      if (atStart) {
        if (text === 'function') pendingFunctionBody = true;
        else {
          const a = skipNewlines(ti + 1);
          const b = skipNewlines(a + 1);
          const c = skipNewlines(b + 1);
          if (
            tokens[a]?.type === 'op' && tokens[a].value === '(' &&
            tokens[b]?.type === 'op' && tokens[b].value === ')' &&
            tokens[c]?.type === 'word' && src.slice(tokens[c].start, tokens[c].end) === '{'
          ) {
            pendingFunctionBody = true;
          }
        }
      }
      if (pendingFunctionBody && raw === '{') {
        pendingFunctionBody = false;
        const stdinEntry = groupPipes.length > 0 ? groupPipes[groupPipes.length - 1] : null;
        functionStack.push({
          scopes, blockDepth, listScopes, braceDepth: 1, execStdin, noclobber, physical, stdinEntry,
          entryStdin: stdinEntry?.stdin, entryExec: stdinEntry?.exec,
        });
        listScopes = scopes;
        commandTokens.push(token);
      } else if (functionStack.length > 0 && syntacticBrace && atStart) {
        const top = functionStack[functionStack.length - 1];
        if (raw === '{') top.braceDepth += 1;
        else {
          top.braceDepth -= 1;
          if (top.braceDepth === 0) {
            functionStack.pop();
            scopes = top.scopes;
            blockDepth = top.blockDepth;
            listScopes = top.listScopes;
            execStdin = top.execStdin;
            noclobber = top.noclobber;
            physical = top.physical;
            if (top.stdinEntry !== null) {
              top.stdinEntry.stdin = top.entryStdin;
              top.stdinEntry.exec = top.entryExec;
            }
          }
        }
        commandTokens.push(token);
      } else if (raw === '{' && atStart) {
        const stage = pipelineStage || piped;
        const closeIndex = findGroupClose(ti, 'brace');
        const redirTokens = trailingGroupRedir(closeIndex);
        const asyncGroup = backgroundContinuation(closeIndex);
        const groupStdin = piped ? true : asyncGroup ? false : currentShellStdin();
        const redir = groupRedirValue(redirTokens, groupStdin);
        const redirStatuses = redirTokens.length > 0 ? scopes.map((scope) => redirectionFailure(redirTokens, src, scope, noclobber)) : [];
        const redirHit = analyzeRedirections(redirTokens, scopes, groupStdin);
        if (redirHit) return redirHit;
        openGroup(redir, asyncGroup);
        listStdin = captureStdinState();
        braceStack.push({
          scopes, listScopes, blockDepth, stage, execStdin, asyncGroup, noclobber, physical,
          conditional: conditionalNext || blockDepth > 0 || braceStack.some((frame) => frame.conditional),
          restoresStdin: redir !== null,
          redirFailed: redirStatuses.includes('failed'),
          redirUnknown: redirStatuses.includes('unknown'),
        });
        if (stage) {
          pipelineStage = false;
          piped = false;
        }
        commandTokens.push(token);
      } else if (raw === '}' && atStart && braceStack.length > 0) {
        const frame = braceStack.pop();
        const groupEntry = groupPipes.pop();
        const redirEnd = skipRedirections(ti + 1);
        const next = skipNewlines(redirEnd);
        const trailingPipe = tokens[next]?.type === 'op' && (tokens[next].value === '|' || tokens[next].value === '|&');
        listScopes = frame.listScopes;
        if (frame.stage || trailingPipe || frame.asyncGroup) {
          scopes = frame.scopes;
          blockDepth = frame.blockDepth;
          execStdin = frame.execStdin;
          noclobber = frame.noclobber;
          physical = frame.physical;
          piped = false;
          pipelineStage = false;
        } else if (frame.redirFailed) {
          scopes = frame.scopes;
          blockDepth = frame.blockDepth;
          execStdin = frame.execStdin;
          noclobber = frame.noclobber;
          physical = frame.physical;
        } else if (frame.restoresStdin || frame.redirUnknown) {
          execStdin = frame.execStdin;
        } else if (groupEntry !== undefined && groupEntry.exec !== null) {
          const parent = groupPipes.length > 0 ? groupPipes[groupPipes.length - 1] : null;
          if (parent !== null) {
            parent.stdin = groupEntry.exec;
            parent.exec = groupEntry.exec;
          } else {
            // The brace body runs in the current shell: the active block frame, not the shell level, reads stdin next.
            const block = blockStack.length > 0 && groupPipes.length === blockStack[blockStack.length - 1].groupDepth
              ? blockStack[blockStack.length - 1] : null;
            if (block !== null) block.stdin = groupEntry.exec;
            else execStdin = groupEntry.exec;
          }
        }
        if (frame.redirUnknown && !frame.stage && !trailingPipe && !frame.asyncGroup && !frame.redirFailed) {
          const nextScopes = [];
          for (const scope of scopes) addScope(nextScopes, scope);
          for (const scope of frame.scopes) addScope(nextScopes, scope);
          scopes = nextScopes;
        }
        commandTokens.push(token);
        ti = redirEnd - 1;
      } else {
        commandTokens.push(token);
      }
    } else if (token.type === 'redir') {
      commandTokens.push(token);
    }
  }
  return flush(false);
}
// The arguments before the first -- that actually ends options. A -- consumed as an option value is kept with its option.
function optionArgs(args, valued = { short: '', long: [] }) {
  const kept = [];
  for (let i = 0; i < args.length; i += 1) {
    const { text } = args[i];
    if (text === '--') break;
    kept.push(args[i]);
    if (text.startsWith('--')) {
      if (!text.includes('=') && valued.long.includes(text) && i + 1 < args.length) {
        i += 1;
        kept.push(args[i]);
      }
    } else if (isShortCluster(text)) {
      const letter = valueLetter(text, valued);
      if (letter !== undefined && text.indexOf(letter) === text.length - 1 && i + 1 < args.length) {
        i += 1;
        kept.push(args[i]);
      }
    }
  }
  return kept;
}

// The operands of find: the starting points before its first expression. -H, -L, -P and -O take no operand; -D takes its
// debug options as the next word (or attached).
function findOperands(args) {
  const paths = [];
  let ended = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!ended && arg.text === '--') {
      ended = true;
      continue;
    }
    if (!ended) {
      if (/^-(H|L|P|O\d*)$/.test(arg.text)) continue;
      if (arg.text === '-D') {
        i += 1;
        continue;
      }
      if (arg.text.startsWith('-D') && arg.text.length > 2) continue;
    }
    // -- ends find's own options, but expression operators are still not starting paths.
    if (arg.text.startsWith('-') || arg.text === '(' || arg.text === '!') break;
    paths.push(arg);
  }
  return paths;
}

// The positional arguments, including words after -- (where option parsing ends, so a hyphen-leading pattern is a word).
function positionals(args) {
  const kept = [];
  let ended = false;
  for (const arg of args) {
    if (!ended && arg.text === '--') {
      ended = true;
      continue;
    }
    if (ended || !isOption(arg.text)) kept.push(arg);
  }
  return kept;
}

// The option letter of a short cluster that takes a value (the -t of -tpy, the -A of -A2): its value is the rest of the word, or the next word.
const valueLetter = (text, valued) => [...text.slice(1)].find((letter) => valued.short.includes(letter));

// The arguments without the values of the options that take one. The options themselves stay, so the flags are still read.
function withoutOptionValues(args, valued) {
  const kept = [];
  for (let i = 0; i < args.length; i += 1) {
    const { text } = args[i];
    if (text === '--') {
      for (let k = i; k < args.length; k += 1) kept.push(args[k]);
      break;
    }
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

// Whether the actual options supply the pattern (-e/-f/--regexp/--file) or list files (--files). Values consumed by other
// options are skipped, so a value such as --replace -foo is not read as -f.
function patternMode(args, valued) {
  let patternGiven = false;
  let noPattern = false;
  const options = optionArgs(args, valued);
  for (let i = 0; i < options.length; i += 1) {
    const text = options[i].text;
    if (text === '--files') {
      noPattern = true;
      continue;
    }
    if (/^--(regexp|file)(=|$)/.test(text)) {
      patternGiven = true;
      if (!text.includes('=')) i += 1;
      continue;
    }
    if (text.startsWith('--')) {
      if (!text.includes('=') && valued.long.includes(text)) i += 1;
      continue;
    }
    if (isShortCluster(text)) {
      for (let k = 1; k < text.length; k += 1) {
        const letter = text[k];
        if (letter === 'e' || letter === 'f') patternGiven = true;
        if (valued.short.includes(letter)) {
          if (k === text.length - 1) i += 1;
          break;
        }
      }
    }
  }
  return { patternGiven, noPattern };
}

// The operands of a pattern search (grep, rg, ag, ack): the first operand is the pattern, unless -e or -f gives one, or --files
// lists files without a pattern.
function patternOperands(args, valued) {
  const paths = positionals(withoutOptionValues(args, valued));
  const { patternGiven, noPattern } = patternMode(args, valued);
  return patternGiven || noPattern ? paths : paths.slice(1);
}

// True when a piped searcher reads the piped content as its input. --files lists the working directory, and a pattern file of -
// (rg -f - / --file=-) takes the patterns from stdin instead.
function stdinSearchesInput(name, args, valued) {
  if (!STDIN_SEARCHERS.has(name)) return false;
  const options = optionArgs(args, valued);
  for (let i = 0; i < options.length; i += 1) {
    const text = options[i].text;
    if (text === '--files') return false;
    if (text === '-f' || text === '--file') {
      if (options[i + 1]?.text === '-') return false;
      i += 1;
      continue;
    }
    if (text.startsWith('--file=')) {
      if (text.slice('--file='.length) === '-') return false;
      continue;
    }
    if (text.startsWith('--')) {
      if (!text.includes('=') && valued.long.includes(text)) i += 1;
      continue;
    }
    if (isShortCluster(text)) {
      for (let k = 1; k < text.length; k += 1) {
        const letter = text[k];
        if (letter === 'f') {
          const value = k === text.length - 1 ? options[i + 1]?.text : text.slice(k + 1);
          if (value === '-') return false;
          if (k === text.length - 1) i += 1;
          break;
        }
        if (valued.short.includes(letter)) {
          if (k === text.length - 1) i += 1;
          break;
        }
      }
    }
  }
  return true;
}

// GNU grep's long options, for resolving getopt_long's unambiguous prefixes (such as --rec for --recursive).
const GREP_LONG_OPTIONS = [
  '--after-context', '--basic-regexp', '--before-context', '--binary', '--binary-files', '--byte-offset', '--color',
  '--colour', '--context', '--count', '--dereference-recursive', '--devices', '--directories', '--exclude', '--exclude-dir',
  '--exclude-from', '--extended-regexp', '--file', '--files-with-matches', '--files-without-match', '--fixed-strings',
  '--group-separator', '--help', '--ignore-case', '--include', '--initial-tab', '--invert-match', '--label', '--line-buffered',
  '--line-number', '--line-regexp', '--max-count', '--no-filename', '--no-group-separator', '--no-ignore-case',
  '--no-messages', '--null', '--null-data', '--only-matching', '--perl-regexp', '--quiet', '--recursive', '--regexp',
  '--silent', '--text', '--version', '--with-filename', '--word-regexp',
];
function grepLongOption(name) {
  if (name.length < 3 || !name.startsWith('--')) return null;
  // An exact option name wins: --exclude is its own option even though --exclude-dir and --exclude-from share the prefix.
  if (GREP_LONG_OPTIONS.includes(name)) return name;
  const matches = GREP_LONG_OPTIONS.filter((option) => option.startsWith(name));
  return matches.length === 1 ? matches[0] : null;
}

function resolveLongOptionPrefix(name, options) {
  if (name.length < 3 || !name.startsWith('--')) return null;
  if (options.includes(name)) return name;
  const matches = options.filter((option) => option.startsWith(name));
  return matches.length === 1 ? matches[0] : null;
}

function normalizeLongArgs(args, options, valued = { short: '', long: [] }) {
  let ended = false;
  const normalized = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (ended) {
      normalized.push(arg);
      continue;
    }
    if (arg.text === '--') {
      ended = true;
      normalized.push(arg);
      continue;
    }
    if (arg.text.startsWith('--')) {
      const eq = arg.text.indexOf('=');
      const name = eq === -1 ? arg.text : arg.text.slice(0, eq);
      const resolved = resolveLongOptionPrefix(name, options);
      const canonical = resolved ?? name;
      const text = resolved === null ? arg.text : eq === -1 ? resolved : resolved + arg.text.slice(eq);
      normalized.push(text === arg.text ? arg : { ...arg, text });
      if (eq === -1 && valued.long.includes(canonical) && i + 1 < args.length) {
        normalized.push(args[i + 1]);
        i += 1;
      }
      continue;
    }
    if (isShortCluster(arg.text)) {
      let consumesNext = false;
      for (let k = 1; k < arg.text.length; k += 1) {
        if (valued.short.includes(arg.text[k])) {
          if (k === arg.text.length - 1) consumesNext = true;
          break;
        }
      }
      normalized.push(arg);
      if (consumesNext && i + 1 < args.length) {
        normalized.push(args[i + 1]);
        i += 1;
      }
      continue;
    }
    normalized.push(arg);
  }
  return normalized;
}

function normalizeGrepArgs(args, valued) {
  return normalizeLongArgs(args, GREP_LONG_OPTIONS, valued);
}

const LS_LONG_OPTIONS = [
  '--all', '--almost-all', '--author', '--block-size', '--classify', '--color', '--context', '--dereference',
  '--dereference-command-line', '--dereference-command-line-symlink-to-dir', '--directory', '--dired', '--escape',
  '--file-type', '--format', '--full-time', '--group-directories-first', '--help', '--hide', '--hide-control-chars',
  '--human-readable', '--hyperlink', '--ignore', '--ignore-backups', '--indicator-style', '--inode', '--kibibytes',
  '--literal', '--no-group', '--numeric-uid-gid', '--quote-name', '--quoting-style', '--recursive', '--reverse',
  '--show-control-chars', '--si', '--size', '--sort', '--tabsize', '--time', '--time-style', '--version', '--width',
];

// True when grep is recursive: -r/-R, or the directory action --directories=recurse / -d recurse. Values of options are skipped.
function recursiveGrep(args, valued) {
  const options = optionArgs(args, valued);
  for (let i = 0; i < options.length; i += 1) {
    const text = options[i].text;
    if (text.startsWith('--')) {
      const eq = text.indexOf('=');
      const name = eq === -1 ? text : text.slice(0, eq);
      const normalized = grepLongOption(name);
      if (normalized === '--recursive' || normalized === '--dereference-recursive') return true;
      if (normalized === '--directories') {
        if (eq !== -1) {
          if (text.slice(eq + 1) === 'recurse') return true;
        } else {
          if (options[i + 1]?.text === 'recurse') return true;
          i += 1;
        }
        continue;
      }
      if (eq === -1 && normalized !== null && valued.long.includes(normalized)) i += 1;
      continue;
    }
    if (isShortCluster(text)) {
      for (let k = 1; k < text.length; k += 1) {
        const letter = text[k];
        if (letter === 'r' || letter === 'R') return true;
        if (valued.short.includes(letter)) {
          if (letter === 'd') {
            const value = k === text.length - 1 ? options[i + 1]?.text : text.slice(k + 1);
            if (value === 'recurse') return true;
          }
          if (k === text.length - 1) i += 1;
          break;
        }
      }
    }
  }
  return false;
}
const recursiveLs = (arg) => arg.text === '--recursive' || (isShortCluster(arg.text) && arg.text.includes('R'));

// The options that take a value, per searcher (see withoutOptionValues). Their values are not operands. Long names take the value
// as the next word unless written with =.
const FD_VALUES = {
  short: 'CdtEeSojc',
  long: [
    '--and', '--base-directory', '--batch-size', '--change-newer-than', '--change-older-than', '--changed-after',
    '--changed-before', '--changed-within', '--color', '--exact-depth', '--exclude', '--extension', '--format',
    '--ignore-contain', '--ignore-file', '--max-buffer-time', '--max-depth', '--max-results', '--min-depth', '--newer',
    '--older', '--or', '--owner', '--path-separator', '--search-path', '--size', '--threads', '--type',
  ],
};
const VALUE_OPTIONS = {
  rg: {
    short: 'ABCdEefgjmMrtT',
    long: [
      '--after-context', '--before-context', '--color', '--colors', '--context', '--context-separator', '--dfa-size-limit',
      '--encoding', '--engine', '--field-context-separator', '--field-match-separator', '--file', '--glob', '--hostname-bin',
      '--hyperlink-format', '--iglob', '--ignore-file', '--max-columns', '--max-count', '--max-depth', '--maxdepth', '--max-filesize',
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
    long: [
      '--block-size', '--format', '--hide', '--ignore', '--indicator-style', '--quoting-style', '--sort', '--tabsize',
      '--time', '--time-style', '--width',
    ],
  },
  tree: { short: 'LPIHTo', long: ['--charset', '--filelimit', '--timefmt'] },
  du: { short: 'BtdX', long: ['--block-size', '--exclude', '--exclude-from', '--files0-from', '--max-depth', '--threshold', '--time-style'] },
};

// The operands each recursive search reads, from the arguments after its name ({ word, text } items); null when it does not recurse.
// tree and du always recurse. fd and fdfind are handled by fdTarget (their --search-path and --base-directory name roots too).
const SEARCHERS = {
  find: (args) => findOperands(args),
  rg: patternOperands,
  ag: patternOperands,
  ack: patternOperands,
  grep: (args, valued) => (recursiveGrep(args, valued) ? patternOperands(args, valued) : null),
  ls: (args, valued) => (optionArgs(args, valued).some(recursiveLs) ? positionals(withoutOptionValues(args, valued)) : null),
  tree: (args, valued) => positionals(withoutOptionValues(args, valued)),
  du: (args, valued) => positionals(withoutOptionValues(args, valued)),
};

// The flags of each searcher that give its depth limit: find -maxdepth N, tree -L N, and fd or rg -d N. du's -d/--max-depth
// only limits which totals are printed; it still walks every directory below its operands.
const DEPTH_FLAGS = {
  find: ['-maxdepth'],
  tree: ['-L'],
  fd: ['-d', '--max-depth'],
  fdfind: ['-d', '--max-depth'],
  rg: ['-d', '--max-depth', '--maxdepth'],
};

// True when the effective (last) depth limit of the search is SHALLOW_DEPTH levels or fewer. Values of other options are
// skipped, so a pattern such as rg -e --max-depth=1 is not read as a traversal option; clustered short options are read too.
function isShallow(name, args) {
  const flags = Object.hasOwn(DEPTH_FLAGS, name) ? DEPTH_FLAGS[name] : [];
  const valued = Object.hasOwn(VALUE_OPTIONS, name) ? VALUE_OPTIONS[name] : { short: '', long: [] };
  const options = name === 'find' || name === 'fd' || name === 'fdfind' ? args : optionArgs(args, valued);
  let depth = null;
  for (let i = 0; i < options.length; i += 1) {
    const text = options[i].text;
    if (name === 'find' && findExecOption(text)) {
      let j = i + 1;
      while (j < options.length) {
        const end = options[j].text;
        if (end === ';') break;
        if (
          end === '+' && (text === '-exec' || text === '-execdir') &&
          j > i + 1 && options[j - 1].text === '{}'
        ) break;
        j += 1;
      }
      i = j;
      continue;
    }
    if (name === 'find' && text === '-fprintf') {
      i += 2;
      continue;
    }
    if (name === 'find' && findValuePredicate(text)) {
      i += 1;
      continue;
    }
    if ((name === 'fd' || name === 'fdfind') && text === '--') break;
    if ((name === 'fd' || name === 'fdfind') && fdExecOption(text, valued)) {
      let j = i + 1;
      while (j < options.length && options[j].text !== ';') j += 1;
      i = j;
      continue;
    }
    let isDepth = false;
    for (const flag of flags) {
      let value;
      if (text === flag) value = options[i + 1]?.text;
      else if (flag.startsWith('--') && text.startsWith(`${flag}=`)) value = text.slice(flag.length + 1);
      else if (!flag.startsWith('--') && text.startsWith(flag) && text.length > flag.length) value = text.slice(flag.length);
      if (value === undefined) continue;
      isDepth = true;
      depth = /^\d+$/.test(value) ? Number(value) : null;
      if (text === flag) i += 1;
    }
    if (isDepth) continue;
    if (text.startsWith('--')) {
      if (!text.includes('=') && valued.long.includes(text)) i += 1;
      continue;
    }
    if (isShortCluster(text)) {
      for (let k = 1; k < text.length; k += 1) {
        const letter = text[k];
        const shortFlag = flags.find((flag) => !flag.startsWith('--') && flag.length === 2 && flag[1] === letter);
        if (shortFlag !== undefined) {
          const value = k === text.length - 1 ? options[i + 1]?.text : text.slice(k + 1);
          depth = /^\d+$/.test(value ?? '') ? Number(value) : null;
          if (k === text.length - 1) i += 1;
          break;
        }
        if (valued.short.includes(letter)) {
          if (k === text.length - 1) i += 1;
          break;
        }
      }
    }
  }
  return depth !== null && depth <= SHALLOW_DEPTH;
}

// True when an option starts find's execution action argument span (-exec COMMAND ; or ... +, and the *dir/-ok forms).
function findExecOption(text) {
  return text === '-exec' || text === '-execdir' || text === '-ok' || text === '-okdir';
}

const FIND_VALUE_PREDICATES = new Set([
  '-amin', '-anewer', '-atime', '-cmin', '-cnewer', '-ctime', '-fls', '-fprint', '-fprint0', '-fstype', '-gid', '-group',
  '-ilname', '-iname', '-inum', '-ipath', '-iregex', '-iwholename', '-links', '-lname', '-mmin', '-mtime', '-name', '-newer',
  '-path', '-perm', '-printf', '-regex', '-regextype', '-samefile', '-size', '-type', '-uid', '-used',
  '-user', '-wholename', '-xtype',
]);
const findValuePredicate = (text) => FIND_VALUE_PREDICATES.has(text) || (text.startsWith('-newer') && text.length > '-newer'.length);

// True when an option starts fd's -x/--exec or -X/--exec-batch argument span.
function fdExecOption(text, valued) {
  if (text === '--exec' || text === '--exec-batch' || text.startsWith('--exec=') || text.startsWith('--exec-batch=')) return true;
  if (!isShortCluster(text) || text.startsWith('--')) return false;
  for (let k = 1; k < text.length; k += 1) {
    const letter = text[k];
    if (letter === 'x' || letter === 'X') return true;
    if (letter === 'C' || valued.short.includes(letter)) return false;
  }
  return false;
}

// The positional words, --search-path values and --base-directory of an fd command. Options that take a value are removed
// (their values are not operands); parsing stops at --, where hyphen-leading patterns and paths are words.
function fdRoots(args, valued) {
  const words = [];
  const searchPaths = [];
  let base = null;
  let ended = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const { text } = arg;
    if (ended) {
      words.push(arg);
      continue;
    }
    if (text === '--') {
      ended = true;
      continue;
    }
    if (text.startsWith('--')) {
      const eq = text.indexOf('=');
      const name = eq === -1 ? text : text.slice(0, eq);
      const inline = eq === -1 ? undefined : text.slice(eq + 1);
      if (name === '--exec' || name === '--exec-batch') {
        let j = i + 1;
        while (j < args.length && args[j].text !== ';') j += 1;
        i = j;
        continue;
      }
      if (name === '--search-path') {
        if (inline !== undefined) searchPaths.push({ inlineWord: arg.word, prefix: text.slice(0, eq + 1) });
        else if (i + 1 < args.length) {
          i += 1;
          searchPaths.push({ word: args[i].word });
        }
        continue;
      }
      if (name === '--base-directory') {
        if (inline !== undefined) base = { inlineWord: arg.word, prefix: text.slice(0, eq + 1) };
        else if (i + 1 < args.length) {
          i += 1;
          base = { word: args[i].word };
        }
        continue;
      }
      if (inline === undefined && valued.long.includes(name)) i += 1;
      continue;
    }
    if (isShortCluster(text)) {
      let consumesNext = false;
      let exec = false;
      for (let k = 1; k < text.length; k += 1) {
        const letter = text[k];
        if (letter === 'C') {
          if (k === text.length - 1) {
            if (i + 1 < args.length) {
              i += 1;
              base = { word: args[i].word };
            }
          } else {
            base = { inlineWord: arg.word, prefix: text.slice(0, k + 1) };
          }
          break;
        }
        if (letter === 'x' || letter === 'X') {
          exec = true;
          break;
        }
        if (valued.short.includes(letter)) {
          if (k === text.length - 1) consumesNext = true;
          break;
        }
      }
      if (exec) {
        let j = i + 1;
        while (j < args.length && args[j].text !== ';') j += 1;
        i = j;
        continue;
      }
      if (consumesNext) i += 1;
      continue;
    }
    if (!isOption(text)) words.push(arg);
  }
  return { words, searchPaths, base };
}

// The path of an fd root option: a shell word, or the inline value of the same word expanded before its option prefix.
function optionPath(entry, ctx, cwd) {
  if (entry.word !== undefined) return bashOperand(entry.word, ctx, cwd);
  const expanded = bashWordText(entry.inlineWord, ctx);
  if (expanded === null) return null;
  const value = expanded.text.slice(entry.prefix.length);
  if (isAbsolute(value)) return value;
  if (cwd === null) return null;
  if (isUnknownTilde(cwd)) return cwd;
  return joinPath(cwd, value);
}

// The root an fd or fdfind command searches: positional paths after the pattern, --search-path roots, or --base-directory
// (which also changes the directory relative paths resolve against) when neither is given.
function fdTarget(args, valued, ctx) {
  const { words, searchPaths, base } = fdRoots(args, valued);
  if (base === null) {
    const roots = words.slice(1);
    if (roots.length > 0) {
      for (const entry of roots) {
        const hit = operandRoot(entry.word, ctx);
        if (hit) return hit;
      }
      return null;
    }
    if (searchPaths.length > 0) return searchPaths.map((entry) => rootAt(optionPath(entry, ctx, processCwd(ctx)), ctx)).find(Boolean) ?? null;
    return rootAt(processCwd(ctx), ctx);
  }
  const basePath = optionPath(base, ctx, processCwd(ctx));
  const roots = words.slice(1);
  if (roots.length > 0) {
    for (const entry of roots) {
      const hit = operandRoot(entry.word, ctx, basePath);
      if (hit) return hit;
    }
    return null;
  }
  if (searchPaths.length > 0) return searchPaths.map((entry) => rootAt(optionPath(entry, ctx, basePath), ctx)).find(Boolean) ?? null;
  if (basePath === null) return null;
  return rootAt(basePath, ctx);
}

// The index of the word after the wrapper at values[at]: its options, the value of each option that takes one, and the operands
// that the wrapper skips (timeout's duration).
function wrapperConsumesNext(val, text) {
  if (wrapperTakesValue(val, text)) return true;
  if (!isShortCluster(text)) return false;
  for (let k = 1; k < text.length; k += 1) {
    if (val.includes(`-${text[k]}`)) return k === text.length - 1;
  }
  return false;
}

function wrapperEnd(values, at, spec) {
  let i = at + 1;
  while (i < values.length) {
    const text = values[i];
    if (text === '--') {
      i += 1;
      break;
    }
    if (!isOption(text)) break;
    i += wrapperConsumesNext(spec.val, text) ? 2 : 1;
  }
  return i + (spec.skip ?? 0);
}

// The context after env's directory options (-C DIR, --chdir=DIR) for the wrapped command only. The shell still expands
// the wrapped command's words in its own cwd (so ~+ stays the shell PWD); env only changes the child process's cwd.
function envContext(words, values, from, to, ctx) {
  let scope = ctx;
  const incomingCwd = processCwd(ctx);
  const base = () => incomingCwd;
  const envValues = ['-u', '-C', '-S', '-a', '--unset', '--chdir', '--argv0'];
  for (let j = from + 1; j < to; ) {
    const text = values[j];
    if (text === '--') break;
    let target;
    if (text === '-C') {
      if (j + 1 >= to) break;
      j += 1;
      target = bashOperand(words[j], scope, base());
      j += 1;
    } else if (text.startsWith('-C') && text.length > 2) {
      const expanded = bashWordText(words[j], scope);
      if (expanded === null) target = null;
      else {
        const value = expanded.text.slice(2);
        target = isAbsolute(value) ? value : base() === null ? null : joinPath(base(), value);
      }
      j += 1;
    } else if (isShortCluster(text)) {
      let letter = null;
      let inline = false;
      let valueStart = -1;
      for (let k = 1; k < text.length; k += 1) {
        if ('uCSa'.includes(text[k])) {
          letter = text[k];
          inline = k < text.length - 1;
          valueStart = k + 1;
          break;
        }
      }
      if (letter === 'C') {
        if (inline) {
          const expanded = bashWordText(words[j], scope);
          if (expanded === null) target = null;
          else {
            const value = expanded.text.slice(valueStart);
            target = isAbsolute(value) ? value : base() === null ? null : joinPath(base(), value);
          }
          j += 1;
        } else {
          if (j + 1 >= to) break;
          j += 1;
          target = bashOperand(words[j], scope, base());
          j += 1;
        }
      } else if (letter !== null) {
        j += inline ? 1 : 2;
        continue;
      } else {
        j += 1;
        continue;
      }
    } else if (text.startsWith('--')) {
      const eq = text.indexOf('=');
      const name = eq === -1 ? text : text.slice(0, eq);
      if (longOption(['--chdir'], name) === '--chdir') {
        if (eq === -1) {
          if (j + 1 >= to) break;
          j += 1;
          target = bashOperand(words[j], scope, base());
          j += 1;
        } else {
          const expanded = bashWordText(words[j], scope);
          if (expanded === null) target = null;
          else {
            const value = expanded.text.slice(eq + 1);
            target = isAbsolute(value) ? value : base() === null ? null : joinPath(base(), value);
          }
          j += 1;
        }
      } else {
        j += !text.includes('=') && wrapperConsumesNext(envValues, text) ? 2 : 1;
        continue;
      }
    } else {
      j += wrapperConsumesNext(envValues, text) ? 2 : 1;
      continue;
    }
    scope = { ...scope, childCwd: typeof target === 'string' ? target : null };
  }
  return scope;
}

const INFO_SHORT_FLAGS = { rg: 'hV', fd: 'hV', fdfind: 'hV', ag: 'hV', grep: 'V' };

// Informational modes of the search tools print help or a version and exit without traversing cwd.
function isInfoMode(name, args, valued = { short: '', long: [] }) {
  const options = optionArgs(args, valued);
  if (options.length === 0) return false;
  if (name === 'find') {
    for (let i = 0; i < options.length; i += 1) {
      const text = options[i].text;
      if (text === '--help' || text === '--version') return true;
      if (/^-(H|L|P|O\d*)$/.test(text)) continue;
      if (text === '-D') {
        i += 1;
        continue;
      }
      if (text.startsWith('-D') && text.length > 2) continue;
      return false;
    }
    return false;
  }
  for (let i = 0; i < options.length; i += 1) {
    const text = options[i].text;
    if ((name === 'fd' || name === 'fdfind') && fdExecOption(text, valued)) {
      let j = i + 1;
      while (j < options.length && options[j].text !== ';') j += 1;
      i = j;
      continue;
    }
    if (text === '--help' || text === '--version') return true;
    if (text.startsWith('--')) {
      if (!text.includes('=') && valued.long.includes(text)) i += 1;
      continue;
    }
    if (isShortCluster(text)) {
      const info = INFO_SHORT_FLAGS[name] ?? '';
      let consumesNext = false;
      for (let k = 1; k < text.length; k += 1) {
        const letter = text[k];
        if (info.includes(letter)) return true;
        if (valued.short.includes(letter)) {
          if (k === text.length - 1) consumesNext = true;
          break;
        }
      }
      if (consumesNext) i += 1;
    }
  }
  return false;
}

// The root a Bash simple command searches, or null. A leading OMC_ALLOW_ROOT_SEARCH=1 assignment lets this one command run.
// stdinInput: a pipe or input redirection feeds the command its input.
function commandTarget(words, src, ctx, stdinInput, shellOptions = {}) {
  // Bash reads a $'...' word as its decoded value: `grep $'-\x72'` is grep -r and `$'\x72g'` is rg. A value the guard cannot
  // decode hides the command, its options or its paths, so it is refused unless this command carries the allow prefix.
  const values = words.map((word) => decodedWordValue(word, src));
  const refuseUndecoded = () => ({ root: 'undecoded', reason: undecodedRefusal() });
  let allowed = false;
  let i = 0;
  for (;;) {
    if (i >= values.length) return null;
    const text = values[i];
    if (text === null) return allowed ? null : refuseUndecoded();
    if (ASSIGNMENT.test(text)) {
      if (text === ALLOW_PREFIX) allowed = true;
      i += 1;
      continue;
    }
    if (text === 'time') {
      i += 1;
      while (values[i] === '-p') i += 1;
      if (values[i] === '--') i += 1;
      continue;
    }
    if (CONTROL_WORDS.has(text)) {
      i += 1;
      continue;
    }
    const name = commandName(text);
    if (SHELLS.has(name)) {
      // bash -c 'script' (and -lc, -xc...) runs the script as a command line of its own. Options that take a value (-o pipefail,
      // --rcfile file, -rcfile file...) consume the word after them; Bash keeps reading invocation options after -c, before the script word.
      if (allowed) return null;
      if (values.slice(i + 1).some((value) => value === null)) return refuseUndecoded();
      // Invocation flags give the launched shell its options: bash -C -c '...' starts with noclobber, -P with physical resolution.
      const nestedOptions = { noclobber: false, physical: false };
      const setInvocationOption = (option, sign) => {
        if (option === 'noclobber') nestedOptions.noclobber = sign === '-';
        else if (option === 'physical') nestedOptions.physical = sign === '-';
      };
      let k = i + 1;
      let runsScript = false;
      let shortOptionSeen = false;
      while (k < values.length) {
        // An expansion in option position is skipped as an unknown option. It does not imply -c: a later -c still sets runsScript.
        // After -c, a double-quoted expansion is the script itself (bash -c "$CMD" find): it is not skipped.
        if (isExpansionWord(words[k]) && !(runsScript && words[k].parts[0].kind === 'double')) {
          shortOptionSeen = true;
          k += 1;
          continue;
        }
        const option = values[k];
        if (!option.startsWith('-') && !option.startsWith('+')) break;
        const sign = option[0];
        if (option === '--') {
          k += 1;
          break;
        }
        // --rcfile and --init-file always take a value. -rcfile and -init-file take one only in bash and sh, before the first short option.
        // Elsewhere they are read as clusters.
        const valueOption = LONG_VALUE_SHELL_OPTIONS.has(option) && (option.startsWith('--') || ((name === 'bash' || name === 'sh') && !shortOptionSeen));
        if (!valueOption && option[1] !== '-') shortOptionSeen = true;
        if (option === '-o' || option === '+o' || option === '-O' || option === '+O' || valueOption) {
          if (option === '-o' || option === '+o') setInvocationOption(values[k + 1], sign);
          k += 2;
          continue;
        }
        if (isShortCluster(option)) {
          let valueWords = 0;
          for (let ci = 1; ci < option.length; ci += 1) {
            const letter = option[ci];
            if (letter === 'c') runsScript = true;
            else if (letter === 'C') setInvocationOption('noclobber', sign);
            else if (letter === 'P') setInvocationOption('physical', sign);
            if (letter === 'o' || letter === 'O') {
              // In the other shells only a final o or O takes the next word.
              const takesWord = NEXT_WORD_OPTION_SHELLS.has(name) || ci === option.length - 1;
              if (!takesWord) break;
              setInvocationOption(values[k + valueWords + 1], sign);
              valueWords += 1;
              if (!NEXT_WORD_OPTION_SHELLS.has(name)) break;
            }
          }
          k += 1 + valueWords;
          continue;
        }
        k += 1;
      }
      if (!runsScript || k >= values.length) return null;
      const scriptWord = bashWordText(words[k], ctx);
      if (scriptWord === null) return null;
      let scriptText = scriptWord.text;
      if (scriptWord.tilde) {
        const expanded = absolutePath(scriptText, ctx, true);
        if (typeof expanded !== 'string') return null;
        scriptText = expanded;
      } else if (scriptWord.glob) {
        return null;
      }
      const nested = { ...ctx, cwd: processCwd(ctx) };
      delete nested.childCwd;
      return bashTarget(scriptText, nested, stdinInput, nestedOptions);
    }
    if (name === 'fd' || name === 'fdfind') {
      if (allowed) return null;
      if (values.slice(i + 1).some((value) => value === null)) return refuseUndecoded();
      const args = words.slice(i + 1).map((word, k) => ({ word, text: values[i + 1 + k] }));
      if (isInfoMode(name, args, VALUE_OPTIONS[name])) return null;
      if (isShallow(name, args)) return null;
      return fdTarget(args, VALUE_OPTIONS[name], ctx);
    }
    if (Object.hasOwn(SEARCHERS, name)) {
      if (allowed) return null;
      if (values.slice(i + 1).some((value) => value === null)) return refuseUndecoded();
      const args = words.slice(i + 1).map((word, k) => ({ word, text: values[i + 1 + k] }));
      const searchArgs =
        name === 'grep' ? normalizeGrepArgs(args, VALUE_OPTIONS[name]) :
        name === 'ls' ? normalizeLongArgs(args, LS_LONG_OPTIONS, VALUE_OPTIONS[name]) :
        args;
      if (isInfoMode(name, searchArgs, VALUE_OPTIONS[name]) || isShallow(name, searchArgs)) return null;
      const operands = SEARCHERS[name](searchArgs, VALUE_OPTIONS[name]);
      if (operands === null) return null;
      if (operands.length === 0) return stdinInput && stdinSearchesInput(name, searchArgs, VALUE_OPTIONS[name]) ? null : rootAt(processCwd(ctx), ctx);
      for (const arg of operands) {
        const hit = operandRoot(arg.word, ctx);
        if (hit) return hit;
      }
      return null;
    }
    const spec = Object.hasOwn(GIT_WRAPPERS, name) ? GIT_WRAPPERS[name] : null;
    // A wrapper whose options are scanned (su, sg, strace...) is not read here: the command it runs is unknown.
    if (spec === null || spec.scan) return null;
    if (values.slice(i + 1).some((value) => value === null)) return refuseUndecoded();
    const next = wrapperEnd(values, i, spec);
    // command -v/-V only queries an executable; it does not run the search.
    if (name === 'command' && values.slice(i + 1, next).some((text) => isShortCluster(text) && /[vV]/.test(text))) return null;
    if (name === 'env') ctx = envContext(words, values, i, next, ctx);
    i = next;
  }
}

// The context after a cd: the directory the commands that follow it in the same list run in, null when its target is unknown. undefined
// when the command is not a cd.
function isDirectoryPath(path) {
  if (typeof path !== 'string') return false;
  const real = realOf(path);
  if (real === null) return false;
  try {
    return statSync(real).isDirectory();
  } catch {
    return false;
  }
}

// Whether every pathname component of the original cd operand can actually be traversed. resolve() would otherwise erase a
// missing directory before a following "..".
function traversableDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  const root = parse(path).root;
  const stack = [];
  const validDirectory = (logical) => {
    const real = realOf(logical);
    if (real === null) return false;
    try {
      return statSync(real).isDirectory();
    } catch {
      return false;
    }
  };
  for (const part of path.slice(root.length).split(/[\\/]+/)) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
      const logical = `${root}${stack.join(sep)}`;
      if (!validDirectory(logical)) return false;
      continue;
    }
    stack.push(part);
    const logical = `${root}${stack.join(sep)}`;
    if (!validDirectory(logical)) return false;
  }
  return true;
}

function afterCd(words, src, ctx, shellPhysical = false) {
  // Only the cd builtin changes the shell's directory: CD and ./cd are different (or missing) commands.
  const k = executingCommandIndex(words, src);
  if (k < 0 || k >= words.length || wordValue(words[k], src) !== 'cd') return undefined;
  const rest = words.slice(k + 1);
  const args = [];
  let physical = shellPhysical;
  let optionsDone = false;
  for (const word of rest) {
    const text = wordValue(word, src);
    if (!optionsDone) {
      if (text === '--') {
        optionsDone = true;
        continue;
      }
      if (isOption(text)) {
        // Bash cd accepts only -L, -P and -e (and --); any other option fails and leaves the cwd unchanged.
        if (text.startsWith('--')) return ctx;
        for (const letter of text.slice(1)) {
          if (letter === 'P') physical = true;
          else if (letter === 'L') physical = false;
          else if (letter !== 'e') return ctx;
        }
        continue;
      }
      optionsDone = true;
    }
    args.push(word);
  }
  if (args.length > 1) return ctx;
  if (args.length === 0) {
    if (ctx.home === null) return { ...ctx, oldpwd: ctx.cwd, cwd: null };
    if (!isDirectoryPath(ctx.home)) return ctx;
    return { ...ctx, oldpwd: ctx.cwd, cwd: ctx.home };
  }
  if (wordValue(args[0], src) === '-') {
    if (typeof ctx.oldpwd !== 'string') return { ...ctx, oldpwd: ctx.cwd, cwd: null };
    if (!isDirectoryPath(ctx.oldpwd)) return ctx;
    return { ...ctx, oldpwd: ctx.cwd, cwd: ctx.oldpwd };
  }
  const expandedTarget = bashWordText(args[0], ctx);
  const rawTarget = bashOperand(args[0], ctx);
  if (typeof rawTarget !== 'string') return { ...ctx, oldpwd: ctx.cwd, cwd: null };
  // Bash's cd defaults to logical resolution (-L): .. is processed before resolving symlinks, but the original pathname must
  // still be traversable before the normalized target is accepted. -P resolves physically.
  // A physical option that a conditional setter may have changed leaves both resolutions possible; each valid target is a scope.
  const kinds = physical === 'maybe' ? ['logical', 'physical'] : [physical ? 'physical' : 'logical'];
  const targets = [];
  for (const kind of kinds) {
    const target = kind === 'physical' ? realOf(rawTarget) : resolve(rawTarget);
    if (!isDirectoryPath(target)) continue;
    if (kind === 'logical' && !traversableDirectory(rawTarget)) continue;
    if (!targets.includes(target)) targets.push(target);
  }
  // A failed cd leaves the shell in its incoming directory.
  if (targets.length === 0) return ctx;
  const nextScopes = targets.map((target) => ({ ...ctx, oldpwd: ctx.cwd, cwd: target }));
  if (expandedTarget !== null && expandedTarget.glob) return { ambiguous: true, scope: nextScopes[0] };
  return nextScopes.length === 1 ? nextScopes[0] : nextScopes;
}

function bashTarget(command, ctx, inheritedStdin = false, shellOptions = {}) {
  if (typeof command !== 'string') return null;
  const { tokens, heredocs } = tokenizeBash(command);
  return bashList(tokens, command, ctx, heredocs, inheritedStdin, shellOptions);
}

// The root a tool call reads, or null: { root, reason } when the call searches the filesystem root, the home directory or a directory
// that holds the home directory. toolInput: the tool_input of the call; cwd: its working directory; home: the home directory.
export function rootSearchTarget(toolName, toolInput, { cwd, home = homedir() } = {}) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const ctx = {
    cwd: typeof cwd === 'string' && cwd !== '' ? resolve(cwd) : process.cwd(),
    oldpwd: null,
    home: homeOf(home),
  };
  if (toolName === 'Bash' || toolName === 'Monitor') return bashTarget(input.command, ctx); // bashTarget reads no text from a Monitor without a command
  if (toolName === 'Glob') return globTarget(input, ctx);
  if (toolName === 'Grep') return rootAt(searchPath(input.path, ctx), ctx);
  return null;
}
