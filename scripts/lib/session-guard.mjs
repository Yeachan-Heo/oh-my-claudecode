// The session guard: the state of one session (careful and freeze), the freeze verdict for the write tools and the careful label
// of a Bash command. The state file is written by scripts/session-guard-cli.mjs and read by the PreToolUse hook
// (pre-tool-enforcer.mjs, OMC_SESSION_GUARD=1). It guards against mistakes; a model that runs the CLI itself can switch it off.

import { editFileTargets, isEditFileTool } from './edit-file-targets.mjs';
import process from 'node:process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { WRITE_PATH_FIELDS, WRITE_TOOLS, walkKernelPath } from './kernel-path.mjs';
import { CONFLICT_WRITE_TOOL, OFFLOAD_WRITE_TOOL, offloadTargetsOf, offloadWriteRoot, patchTargetsOf, patchWriterRoot, PATCH_UNDO_TOOL, PATCH_WRITE_TOOL } from './patch-targets.mjs';
import { ansiValue, MAX_NESTING, tokenizeBash, walkBashParts, walkParts, wordValue } from './shell-parse.mjs';
import {
  envSplitWords,
  executableName,
  EXPANDED_COMMAND,
  GIT_GLOBAL_VALUE_OPTIONS,
  INPUT_TEXT,
  isDescriptorName,
  isReplaced,
  POSIX_SHELL_OPTIONS,
  readShellOptions,
  replaceOption,
  SHELL_NAMES,
  SHELL_OPTIONS,
  shellWord,
  trapActionIndex,
  UNDECODED,
} from './shell-options.mjs';
import { DEV_WRAPPERS, GIT_WRAPPERS, longOption, wrapperTakesValue } from './shell-wrappers.mjs';
import { resolveSessionStatePathsForHook } from './state-root.mjs';

const GUARD_STATE_NAME = 'guard';
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SQL_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3']);
// Reserved words that may lead a simple command (after ';', '&&' or a pipe, or in a group): the command is the word after them.
const LEADING_RESERVED = new Set(['then', 'do', 'else', 'elif', '{', '!', 'if', 'while', 'until']);
const SQL_DROP = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE)\b/i;
const SQL_OVERDEEP = '__omc_sql_overdeep__';
const isSqlIdentifierChar = (char) => char !== undefined && (/[A-Za-z0-9_$]/.test(char) || char.charCodeAt(0) > 0x7f);
const isSqlIdentifierStart = (char) => char !== undefined && (/[A-Za-z_]/.test(char) || char.charCodeAt(0) > 0x7f);

// The label of a command the guard cannot read: a tokenizer error, or a command name whose value is not known before it runs (an
// expansion, or an ANSI-C text: $RM, $'\x72m', a back quote). Asked, not run.
const UNREADABLE_LABEL = 'a command the guard cannot read';
// The word kinds of the tokenizer whose value is only known when the command runs (ansi: its escapes are not decoded by wordValue).
const OPAQUE_KINDS = new Set(['param', 'cmdsub', 'procsub', 'arith', 'backtick', 'ansi', 'group']);

// The OMC root of the session states: $OMC_STATE_DIR or ~/.omc. It is the same for every working directory, so a `cd` into
// another repository does not lose the state of a session (the state root of a repository depends on the directory).
export function guardOmcRoot() {
  return process.env.OMC_STATE_DIR || join(homedir(), '.omc');
}

// The resolved paths of a session's guard state, through the canonical session-state resolver. A session id that fails the
// resolver's validation is hashed by the resolver, so no id writes outside the session folder.
export async function guardStatePaths(omcRoot, sessionId) {
  return resolveSessionStatePathsForHook(omcRoot, GUARD_STATE_NAME, sessionId, {
    omcRoot,
    hashInvalidSessionId: true,
  });
}

// The state {careful, freeze, since} of a session, or null when there is none or the file does not read as one.
export async function readGuardState(omcRoot, sessionId) {
  const { readPath } = await guardStatePaths(omcRoot, sessionId);
  try {
    const state = JSON.parse(readFileSync(readPath, 'utf8'));
    if (state === null || typeof state !== 'object' || typeof state.careful !== 'boolean') return null;
    if (state.freeze !== null && typeof state.freeze !== 'string') return null;
    return state;
  } catch {
    return null;
  }
}

export async function writeGuardState(omcRoot, sessionId, state) {
  const { writePath } = await guardStatePaths(omcRoot, sessionId);
  mkdirSync(dirname(writePath), { recursive: true });
  const temp = `${writePath}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state)}\n`);
  renameSync(temp, writePath);
}

export async function removeGuardState(omcRoot, sessionId) {
  const { readPath, writePath } = await guardStatePaths(omcRoot, sessionId);
  rmSync(readPath, { force: true });
  if (writePath !== readPath) rmSync(writePath, { force: true });
}

function insideDirectory(path, directory) {
  const rel = relative(directory, path);
  return rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel));
}

// The paths a write call names: the path fields of a built-in writer or of conflict_resolve; the path fields and the patch headers of
// a patch or text call. Other tools name none.
function writeTargetsOf(toolName, toolInput) {
  if (toolInput === null || typeof toolInput !== 'object' || Array.isArray(toolInput)) return [];
  const fields = WRITE_PATH_FIELDS.map((field) => toolInput[field]).filter((value) => typeof value === 'string' && value.trim() !== '');
  if (PATCH_WRITE_TOOL.test(toolName)) return [...fields, ...patchTargetsOf(toolInput)];
  // offload_task replaces the entry at its target (rename), so the directory of the entry counts as well as what a link there leads to.
  if (OFFLOAD_WRITE_TOOL.test(toolName)) return offloadTargetsOf(toolInput).flatMap((target) => [target, dirname(target)]);
  if (isEditFileTool(toolName)) return typeof toolInput.input === 'string' ? [...fields, ...editFileTargets(toolInput.input)] : fields;
  return WRITE_TOOLS.has(toolName) || CONFLICT_WRITE_TOOL.test(toolName) ? fields : [];
}

// For a write call with a frozen directory: the first path of the call that the kernel does not reach inside that directory
// ({ path, frozen }), or null. A path that cannot be resolved is outside. apply_patch_undo names no path, so it is refused. Other
// tools, and calls without a path, are not judged. The paths resolve against cwd; the patch, text and edit_file tools resolve them
// against the writer's project root (patchWriterRoot of cwd).
export function freezeVerdict(toolName, toolInput, cwd, guard) {
  if (!guard?.freeze) return null;
  if (PATCH_UNDO_TOOL.test(toolName)) return { path: 'apply_patch_undo', frozen: guard.freeze };
  // The patch, text and edit_file tools write to resolve(root, value) and conflict_resolve to resolve(cwd, value), the paths the
  // writers take: `..` is taken before a link is followed.
  const rooted = PATCH_WRITE_TOOL.test(toolName) || isEditFileTool(toolName);
  const offload = OFFLOAD_WRITE_TOOL.test(toolName);
  const lexical = rooted || offload || CONFLICT_WRITE_TOOL.test(toolName);
  const base = offload ? offloadWriteRoot(cwd) : rooted ? patchWriterRoot(cwd) : cwd;
  for (const value of writeTargetsOf(toolName, toolInput)) {
    const real = walkKernelPath(lexical ? resolve(base, value) : value, base);
    if (real === null || !insideDirectory(real, guard.freeze)) return { path: value, frozen: guard.freeze };
  }
  return null;
}

// True when a word holds a part whose value is not known before the command runs (see OPAQUE_KINDS).
function isOpaque(token) {
  let opaque = false;
  walkBashParts([token], (part) => {
    if (OPAQUE_KINDS.has(part.kind)) opaque = true;
  });
  return opaque;
}

// Expansions whose value is not known before the command runs: unlike an ansi part, which decodedValue decodes (or refuses as null),
// these can supply options, a subcommand, or SQL text at run time.
const DYNAMIC_KINDS = new Set(['param', 'cmdsub', 'procsub', 'arith', 'backtick']);

function isDynamic(token) {
  let dynamic = false;
  walkBashParts([token], (part) => {
    if (DYNAMIC_KINDS.has(part.kind)) dynamic = true;
  });
  return dynamic;
}

// True when an expansion can supply several argv entries: an unquoted dynamic part, or a quoted positional/array [@] expansion.
function splitsIntoWords(token) {
  if (token.parts.some((part) => DYNAMIC_KINDS.has(part.kind))) return true;
  let split = false;
  walkParts(token.parts, (part, ancestors) => {
    if (split || part.kind !== 'param' || !ancestors.some((ancestor) => ancestor.kind === 'double')) return;
    const text = part.text ?? '';
    if (text === '$@' || /^\$\{@(?:[:}]|$)/.test(text) || text.includes('[@]')) split = true;
  });
  return split;
}

const EXPANDED_ARGUMENT = /[*?[]|\{[^{}\u0000]*(,|\.\.)[^{}\u0000]*\}/;

// True when an unquoted literal part holds a glob or brace list that Bash expands before the command runs.
function hasExpandedArgument(token) {
  let pattern = '';
  for (const part of token.parts) {
    if (part.kind === 'group') {
      pattern += '*'; // extglob pattern (or array assignment): a runtime expansion
      continue;
    }
    if (part.kind !== 'lit') {
      pattern += 'x'; // quoted and expanded parts contribute content, not expansion syntax
      continue;
    }
    for (let index = 0; index < part.text.length; index += 1) {
      if (part.text[index] === '\\' && index + 1 < part.text.length) {
        pattern += 'x';
        index += 1;
      } else {
        pattern += part.text[index];
      }
    }
  }
  return EXPANDED_ARGUMENT.test(pattern);
}

// The value of a word as the shell reads it, when that is known before the command runs: quote removal, and the escapes of a $'...' text
// decoded (ansiValue). null when a $'...' part does not decode or does not close.
function decodedValue(token, source) {
  let value = '';
  for (const part of token.parts) {
    if (part.kind !== 'ansi') {
      value += wordValue({ parts: [part] }, source);
      continue;
    }
    const decoded = part.closed ? ansiValue(part.text) : null;
    if (decoded === null) return null;
    value += decoded;
  }
  return value;
}

// Each simple command of the tokens (split at the operators) as its words: { text, value, opaque, dynamic }, where text is the word as written in
// the source (an expansion stays as written, so an argument such as the SQL text of psql keeps it), value is the word with its $'...'
// escapes decoded (null when they do not decode, see decodedValue), opaque marks a word whose value is not known (see isOpaque) and
// dynamic marks expansions whose value can supply options, a subcommand, or SQL text at run time (see isDynamic).
function collectSegments(tokens, source, segments, stdinTexts, fdTexts) {
  let current = [];
  let redirectionTarget = false;
  let hereString = false;
  let hereFd = '0';
  const flush = () => {
    if (current.length > 0) segments.push(current);
    current = [];
    redirectionTarget = false;
    hereString = false;
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === 'word') {
      if (redirectionTarget) {
        // The word after a redirection is its target, not an argument or the command; a here-document carries
        // its delimiter in token.target instead and leaves the following words to the command. A here-string's
        // payload is the command's standard input (SQL text for a client, or a script for a shell reader).
        redirectionTarget = false;
        if (hereString) {
          hereString = false;
          const value = decodedValue(token, source);
          const text = value === null || isDynamic(token) ? UNDECODED : value;
          stdinTexts.push(text);
          if (fdTexts) {
            const texts = fdTexts.get(hereFd);
            if (texts) texts.push(text);
            else fdTexts.set(hereFd, [text]);
          }
        }
        continue;
      }
      const next = tokens[index + 1];
      const descriptor = next?.type === 'redir' && next.start === token.end && isDescriptorName(token);
      if (descriptor) continue;
      current.push({
        text: wordValue(token, source),
        value: decodedValue(token, source),
        opaque: isOpaque(token),
        dynamic: isDynamic(token),
        canSplit: splitsIntoWords(token),
        expanded: hasExpandedArgument(token),
      });
    } else if (token.type === 'redir') {
      const fd = token.fd ?? '0';
      if (token.value === '<<<') {
        redirectionTarget = true;
        hereString = true;
        hereFd = fd;
      } else if (!token.target) {
        redirectionTarget = true;
        hereString = false;
        // Input redirections other than inline script text: what the descriptor reads is not known before the command runs.
        if (fd !== '0' && (token.value === '<' || token.value === '<&' || token.value === '<>')) {
          if (fdTexts) fdTexts.set(fd, [UNDECODED]);
        }
      } else {
        hereString = false;
      }
    } else if (token.type === 'op') {
      flush();
    }
  }
  flush();
  return segments;
}

const readValue = (word) => (word.value === null ? null : (word.value ?? word.text));

// One option word of a wrapper, at words[index]: { next, text, dynamic, unreadable }. next is the index after the option and its value; text is the
// shell text of a text option (env -S TEXT, -STEXT, --split-string TEXT, --split-string=TEXT) and dynamic marks a text word whose expansion is
// not known before it runs. A short cluster holds the first letter that takes a value: the rest of the word is that value, or the next word when
// nothing follows the letter (getopt: -nu root, -iu PATH).
function readOption(wrapper, textOptions, words, index) {
  const option = readValue(words[index]);
  if (option === null) return { next: index + 1, unreadable: true };
  const wordDynamic = Boolean(words[index].dynamic);
  const unsafeValue = (word) => Boolean(word?.canSplit || word?.expanded);
  const following = words[index + 1] === undefined ? undefined : readValue(words[index + 1]);
  const missingValue = following === null || following === undefined;
  if (option.startsWith('--')) {
    const equals = option.indexOf('=');
    const name = equals === -1 ? option : option.slice(0, equals);
    if (longOption(textOptions, name)) {
      if (equals !== -1) return { next: index + 1, text: option.slice(equals + 1), dynamic: wordDynamic };
      if (missingValue || unsafeValue(words[index + 1])) return { next: index + 2, unreadable: true };
      return { next: index + 2, text: following, dynamic: Boolean(words[index + 1].dynamic) };
    }
    if (wrapperTakesValue(wrapper.val, option)) {
      if (missingValue || unsafeValue(words[index + 1])) return { next: index + 2, unreadable: true };
      return { next: index + 2 };
    }
    return { next: index + 1 };
  }
  for (let at = 1; at < option.length; at += 1) {
    const letter = `-${option[at]}`;
    const attached = option.length > at + 1;
    if (textOptions.includes(letter)) {
      if (attached) return { next: index + 1, text: option.slice(at + 1), dynamic: wordDynamic };
      if (missingValue || unsafeValue(words[index + 1])) return { next: index + 2, unreadable: true };
      return { next: index + 2, text: following, dynamic: Boolean(words[index + 1].dynamic) };
    }
    if (wrapper.opt?.includes(option[at])) return { next: index + 1 };
    if (wrapper.val.includes(letter)) {
      if (!attached && (missingValue || unsafeValue(words[index + 1]))) return { next: index + 2, unreadable: true };
      return { next: index + (attached ? 1 : 2) };
    }
  }
  return { next: index + 1 };
}

// True for an option word that makes the words after the options a shell text (sudo -s, -i, --login, --shell), read as git-guardrails.mjs
// reads it: a short cluster ends at the first letter that takes a value.
function isShellOption(wrapper, shellOptions, word) {
  if (word.startsWith('--')) return shellOptions.includes(word.split('=')[0]);
  for (const letter of word.slice(1)) {
    if (shellOptions.includes(`-${letter}`)) return true;
    if (wrapper.val.includes(`-${letter}`)) return false;
  }
  return false;
}

const WRAPPERS = {
  ...DEV_WRAPPERS,
  gxargs: GIT_WRAPPERS.gxargs,
  gtimeout: GIT_WRAPPERS.gtimeout,
  gnice: GIT_WRAPPERS.gnice,
  chrt: GIT_WRAPPERS.chrt,
  taskset: GIT_WRAPPERS.taskset,
  flock: GIT_WRAPPERS.flock,
  script: GIT_WRAPPERS.script,
};

function wrapperScript(name, option, words, xargs) {
  if (xargs || option.dynamic) return { unreadable: true };
  const tail = words.slice(option.next);
  if (tail.some((word) => readValue(word) === null)) return { unreadable: true };
  const rest = tail.map((word) => (word.dynamic || word.expanded ? '${__OMC_GUARD_DYNAMIC}' : shellWord(readValue(word))));
  if (name === 'env') {
    const splitWords = envSplitWords(option.text);
    if (splitWords === null) return { unreadable: true };
    const first = splitWords[0] ?? '';
    const prefix = first.startsWith('-') || first === 'time' ? 'env' : null;
    return { script: [prefix, ...splitWords.map(shellWord), ...rest].filter((part) => part !== null).join(' ') };
  }
  return { script: [option.text, ...rest].join(' ') };
}

// The wrappers in front of a command (sudo -u root, env A=1, timeout 5), the assignments and the reserved words before it are skipped.
// Returns { words } (the command and its arguments), { script } when a wrapper runs a shell text (env -S, sudo -s): the text and the words after it,
// or { unreadable } when a wrapper word's value is not known before it runs.
function unwrap(words) {
  let index = 0;
  let xargs = false;
  let replace;
  let wrapped = false;
  while (index < words.length) {
    if (words[index].value === null) return { unreadable: true };
    const word = words[index].text;
    if (LEADING_RESERVED.has(word) || ASSIGNMENT.test(word)) {
      index += 1;
      continue;
    }
    if (word === 'function') {
      index += 2;
      continue;
    }
    if (word === 'coproc') {
      // coproc NAME { ...; } runs the group in the background: NAME is not a command.
      index += words[index + 2]?.text === '{' ? 2 : 1;
      continue;
    }
    // An executable word whose value is not known before the command runs may supply the wrapper name and its arguments.
    if (words[index].opaque || EXPANDED_COMMAND.test(word)) return { unreadable: true };
    const name = executableName(word);
    if (!Object.hasOwn(WRAPPERS, name)) break;
    const wrapper = WRAPPERS[name];
    const spec = GIT_WRAPPERS[name] ?? wrapper;
    const textOptions = spec.text ?? [];
    const shellOptions = spec.shell ?? [];
    const underXargs = xargs;
    if (spec.input) xargs = true;
    else if (xargs) wrapped = true;
    index += 1;
    let shell = false;
    while (index < words.length) {
      const optionWord = readValue(words[index]);
      if (optionWord === null) return { unreadable: true };
      if (underXargs && isReplaced(optionWord, replace)) return { unreadable: true };
      if (spec.assign && ASSIGNMENT.test(optionWord)) {
        if (words[index].canSplit || words[index].expanded) return { unreadable: true };
        index += 1;
        continue;
      }
      if (!optionWord.startsWith('-')) break;
      if (words[index].dynamic || words[index].expanded) return { unreadable: true };
      if (spec.replace) {
        const next = words[index + 1] === undefined ? undefined : readValue(words[index + 1]);
        replace = replaceOption(spec, optionWord, next ?? undefined) ?? replace;
      }
      if (isShellOption(wrapper, shellOptions, optionWord)) shell = true;
      const option = readOption(wrapper, textOptions, words, index);
      if (option.unreadable) return { unreadable: true };
      if (option.text !== undefined) return wrapperScript(name, option, words, xargs);
      index = option.next;
    }
    if (shell) {
      if (xargs) return { unreadable: true };
      const tail = words.slice(index);
      const scriptWords = tail.map(readValue);
      if (scriptWords.includes(null) || tail.some((word) => word.dynamic || word.expanded)) return { unreadable: true };
      const [first, ...rest] = scriptWords;
      return { script: first === undefined ? '' : [first, ...rest.map(shellWord)].join(' ') };
    }
    const skip = wrapper.skip ?? 0;
    for (let offset = 0; offset < skip; offset += 1) {
      const skipped = words[index + offset];
      if (skipped === undefined || skipped.value === null || skipped.canSplit || skipped.expanded) return { unreadable: true };
    }
    index += skip;
    if (spec.text && name !== 'env') {
      let at = index;
      while (at < words.length) {
        const optionWord = readValue(words[at]);
        if (optionWord === null) return { unreadable: true };
        if (underXargs && isReplaced(optionWord, replace)) return { unreadable: true };
        if (!optionWord.startsWith('-')) break;
        if (words[at].dynamic || words[at].expanded) return { unreadable: true };
        const option = readOption(wrapper, textOptions, words, at);
        if (option.unreadable) return { unreadable: true };
        if (option.text !== undefined) return wrapperScript(name, option, words, xargs);
        at = option.next;
      }
      index = at;
    }
    if (spec.shellInput) return { words: words.slice(index), xargs, replace, shellInput: true };
  }
  if (xargs && wrapped && index >= words.length) return { unreadable: true };
  return { words: words.slice(index), xargs, replace };
}

const isRecursiveRemoval = (arg) => longOption(['--recursive'], arg) !== undefined || (/^-[^-]/.test(arg) && /[rR]/.test(arg));
const longOptionName = (arg) => {
  const equals = arg.indexOf('=');
  return equals === -1 ? arg : arg.slice(0, equals);
};
// A long force option (including an accepted abbreviation of --force or --force-with-lease), or a short option cluster that holds f (-f, -uf, -fu).
const isForceOption = (arg) => {
  if (/^-[^-]/.test(arg) && arg.includes('f')) return true;
  if (!arg.startsWith('--')) return false;
  return longOption(['--force', '--force-with-lease', '--force-if-includes'], longOptionName(arg)) !== undefined;
};
const isHardResetOption = (arg) => arg !== null && arg.startsWith('--') && longOption(['--hard'], longOptionName(arg)) !== undefined;

// args: argument words, where value is null for an undecodable $'...' text and dynamic/expanded mark an expansion whose words are not known
// before it runs. Such a word could be a flag or the subcommand, so it is unreadable where it can decide the label: before the subcommand, as the
// subcommand, and among the arguments of push, reset and clean.
function gitLabel(words) {
  const unknown = (word) => readValue(word) === null || word.dynamic || word.expanded;
  let index = 0;
  while (index < words.length) {
    const value = readValue(words[index]);
    if (unknown(words[index])) return UNREADABLE_LABEL;
    if (!value.startsWith('-')) break;
    if (GIT_GLOBAL_VALUE_OPTIONS.has(value)) {
      const operand = words[index + 1];
      if (operand === undefined || readValue(operand) === null || operand.canSplit || operand.expanded) return UNREADABLE_LABEL;
      index += 2;
    } else {
      index += 1;
    }
  }
  const subcommandWord = words[index];
  if (subcommandWord && unknown(subcommandWord)) return UNREADABLE_LABEL;
  const subcommand = subcommandWord ? readValue(subcommandWord) : undefined;
  const rest = words.slice(index + 1);
  const hidden = rest.some(unknown) ? UNREADABLE_LABEL : null;
  const values = rest.map((word) => (unknown(word) ? null : readValue(word)));
  const forced = values.some((arg) => arg !== null && isForceOption(arg));
  if (subcommand === 'push') return forced ? 'git push --force' : hidden;
  if (subcommand === 'reset') return values.some(isHardResetOption) ? 'git reset --hard' : hidden;
  if (subcommand === 'clean') return forced ? 'git clean -f' : hidden;
  return null;
}

// The SQL text with comments replaced by a space and the contents of quoted strings and identifiers emptied, so a keyword in a
// comment or a literal is not read as statement syntax. Handles -- line comments, # line comments for MySQL/MariaDB, /* */ block
// comments, '...' strings (a doubled '' is a quote, and client escape-string/backslash rules when given), and "..." / `...` / [...]
// quoted identifiers.
function sqlCode(text, options, depth = 0) {
  if (depth > MAX_NESTING) return SQL_OVERDEEP;
  const { nestedComments, hashComments, executableComments, mysqlDashComments, bracketIdentifiers, dollarQuotes, sqliteParameters, singleBackslash, doubleBackslash, eStringBackslash } = options;
  let code = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (sqliteParameters && char === '.' && (index === 0 || text[index - 1] === '\n' || text[index - 1] === '\r')) {
      // A sqlite3 dot-command starts at the left margin and ends at the line end; its argument is literal text, not SQL, so a quote
      // in it does not open a string that hides the SQL statement on the following lines.
      code += ' ';
      index += 1;
      while (index < text.length && text[index] !== '\n' && text[index] !== '\r') index += 1;
      continue;
    }
    if (sqliteParameters && (char === '$' || char === ':' || char === '@') && (isSqlIdentifierStart(next) || /[0-9_:]/.test(next ?? ''))) {
      code += ' ';
      index += 2;
      while (index < text.length && (isSqlIdentifierChar(text[index]) || text[index] === ':')) index += 1;
      if (text[index] === '(') {
        index += 1;
        while (index < text.length && text[index] !== ')') index += 1;
        if (index < text.length) index += 1;
      }
      continue;
    }
    if (char === '$' && dollarQuotes && (index === 0 || !isSqlIdentifierChar(text[index - 1]))) {
      const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(index));
      if (match) {
        const delimiter = match[0];
        const bodyStart = index + delimiter.length;
        const close = text.indexOf(delimiter, bodyStart);
        const body = close === -1 ? text.slice(bodyStart) : text.slice(bodyStart, close);
        const statement = code.slice(code.lastIndexOf(';') + 1);
        const executableDo = /^\s*DO(?:\s+LANGUAGE\s+[A-Za-z_][A-Za-z0-9_]*)?\s*$/i.test(statement);
        if (executableDo) {
          const bodyCode = sqlCode(body, options, depth + 1);
          code += ` ${bodyCode}${/\bEXECUTE\b/i.test(bodyCode) ? ' DROP TABLE __omc_dynamic_sql__ ' : ''} `;
        } else {
          code += '$$';
        }
        index = close === -1 ? text.length : close + delimiter.length;
        continue;
      }
    }
    if (char === "'" || char === '"' || char === '`') {
      const escapeString = char === "'" && eStringBackslash && isEscapeStringPrefix(text, index);
      const backslash = char === "'" ? (singleBackslash || escapeString) : (char === '"' && doubleBackslash);
      code += `${char}${char}`;
      index += 1;
      while (index < text.length) {
        if (backslash && text[index] === '\\') {
          index += 2;
          continue;
        }
        if (text[index] === char) {
          if (text[index + 1] === char) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (bracketIdentifiers && char === '[') {
      code += '[]';
      index += 1;
      while (index < text.length && text[index] !== ']') index += 1;
      if (index < text.length) index += 1;
      continue;
    }
    const doubleDash = char === '-' && next === '-' && (!mysqlDashComments || /[\s\x00-\x1F]/.test(text[index + 2] ?? ''));
    if (doubleDash || (hashComments && char === '#')) {
      code += ' ';
      index += char === '#' ? 1 : 2;
      while (index < text.length && text[index] !== '\n' && text[index] !== '\r') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      code += ' ';
      if (executableComments && text[index + 2] === '!') {
        index += 3;
        continue;
      }
      index += 2;
      let depth = 1;
      while (index < text.length && depth > 0) {
        if (nestedComments && text[index] === '/' && text[index + 1] === '*') {
          depth += 1;
          index += 2;
        } else if (text[index] === '*' && text[index + 1] === '/') {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }
    code += char;
    index += 1;
  }
  return code;
}

function isEscapeStringPrefix(text, quoteIndex) {
  const letter = text[quoteIndex - 1];
  if (letter !== 'E' && letter !== 'e') return false;
  return quoteIndex < 2 || !/[A-Za-z0-9_$]/.test(text[quoteIndex - 2]);
}

const SQL_DELETE_ALL = /\bDELETE\s+(?:(?:LOW_PRIORITY|QUICK|IGNORE)\s+)*FROM\b/gi;

function parenDepthAt(code, upTo) {
  let depth = 0;
  for (let index = 0; index < upTo; index += 1) {
    if (code[index] === '(') depth += 1;
    else if (code[index] === ')') depth = Math.max(0, depth - 1);
  }
  return depth;
}

// Whether a DELETE has a WHERE in its own query block, not one inside a CTE, a subquery, or a RETURNING expression.
function deleteOwnWhere(code, fromIndex, baseDepth) {
  let depth = baseDepth;
  for (let index = fromIndex; index < code.length; index += 1) {
    const char = code[index];
    if (char === '(') {
      depth += 1;
      continue;
    }
    if (char === ')') {
      depth -= 1;
      if (depth < baseDepth) return false;
      continue;
    }
    if (depth !== baseDepth || !isSqlIdentifierStart(char)) continue;
    if (index > 0 && isSqlIdentifierChar(code[index - 1])) continue;
    let end = index + 1;
    while (end < code.length && isSqlIdentifierChar(code[end])) end += 1;
    const word = code.slice(index, end).toUpperCase();
    if (word === 'WHERE') return true;
    if (word === 'RETURNING') return false;
    index = end - 1;
  }
  return false;
}

function deleteWithoutWhere(statement) {
  for (const match of statement.matchAll(SQL_DELETE_ALL)) {
    const baseDepth = parenDepthAt(statement, match.index);
    if (!deleteOwnWhere(statement, match.index + match[0].length, baseDepth)) return true;
  }
  return false;
}

function sqlVariants(text, dialect) {
  if (dialect === 'psql') {
    const standard = sqlCode(text, { nestedComments: true, hashComments: false, executableComments: false, mysqlDashComments: false, bracketIdentifiers: false, dollarQuotes: true, sqliteParameters: false, singleBackslash: false, doubleBackslash: false, eStringBackslash: true });
    const escape = sqlCode(text, { nestedComments: true, hashComments: false, executableComments: false, mysqlDashComments: false, bracketIdentifiers: false, dollarQuotes: true, sqliteParameters: false, singleBackslash: true, doubleBackslash: false, eStringBackslash: true });
    return standard === escape ? [standard] : [standard, escape];
  }
  if (dialect === 'mysql' || dialect === 'mariadb') {
    const escape = sqlCode(text, { nestedComments: false, hashComments: true, executableComments: true, mysqlDashComments: true, bracketIdentifiers: false, dollarQuotes: false, sqliteParameters: false, singleBackslash: true, doubleBackslash: true, eStringBackslash: false });
    const noEscape = sqlCode(text, { nestedComments: false, hashComments: true, executableComments: true, mysqlDashComments: true, bracketIdentifiers: false, dollarQuotes: false, sqliteParameters: false, singleBackslash: false, doubleBackslash: false, eStringBackslash: false });
    return escape === noEscape ? [escape] : [escape, noEscape];
  }
  return [sqlCode(text, { nestedComments: false, hashComments: false, executableComments: false, mysqlDashComments: false, bracketIdentifiers: dialect === 'sqlite3', dollarQuotes: false, sqliteParameters: dialect === 'sqlite3', singleBackslash: false, doubleBackslash: false, eStringBackslash: false })];
}

// True when one SQL text (an argument, or a here-document body) holds a DROP, a TRUNCATE, or a DELETE FROM whose own query block has no
// WHERE. The statements are the parts split at ';', so a WHERE of a later statement does not make an earlier DELETE FROM safe. Client
// string-escape interpretations are both checked so an escape that hides a keyword in one mode does not hide it in the other.
function sqlLabel(text, dialect) {
  const codes = sqlVariants(text, dialect);
  if (codes.some((code) => code.includes(SQL_OVERDEEP))) return UNREADABLE_LABEL;
  if (codes.some((code) => SQL_DROP.test(code) || code.split(';').some((statement) => deleteWithoutWhere(statement)))) {
    return 'SQL DROP, TRUNCATE or DELETE without WHERE';
  }
  return null;
}

// The label of the first simple command of `words` that the careful mode asks before, or null. `heredocs`: the bodies of the here-documents.
function classify(words, heredocs, depth, fdInputs = new Map()) {
  const { words: rest, script, unreadable, xargs = false, replace, shellInput = false } = unwrap(words);
  if (unreadable) return UNREADABLE_LABEL;
  if (script !== undefined) return classifyText(script, heredocs, depth + 1, fdInputs);
  if (shellInput) {
    for (const text of heredocs) {
      if (text.includes(UNDECODED)) return UNREADABLE_LABEL;
      const label = classifyText(text, [], depth + 1, fdInputs);
      if (label) return label;
    }
  }
  if (rest.length === 0) return null;
  const [command, ...argWords] = rest;
  if (command.opaque || EXPANDED_COMMAND.test(command.text)) return UNREADABLE_LABEL;
  if (xargs && isReplaced(command.text, replace)) return UNREADABLE_LABEL;
  const name = executableName(command.text);
  const args = argWords.map((word) => word.value);
  if (name === 'rm') {
    if (args.some((arg) => arg !== null && isRecursiveRemoval(arg))) return 'rm -r (recursive delete)';
    let optionsEnded = false;
    for (const word of argWords) {
      if (!optionsEnded && word.value === '--') {
        optionsEnded = true;
        continue;
      }
      if (word.value === null) return UNREADABLE_LABEL;
      if (!optionsEnded && (word.dynamic || word.expanded)) return UNREADABLE_LABEL;
    }
    if (xargs) return UNREADABLE_LABEL;
    return null;
  }
  if (name === 'git') {
    const label = gitLabel(argWords);
    if (label) return label;
    return xargs ? UNREADABLE_LABEL : null;
  }
  if (name === 'trap') {
    const operands = argWords.map((word) => readValue(word) ?? '');
    if (/^-[lpP]/.test(operands[0] ?? '')) return null; // prints, whatever the words after it expand to
    const at = trapActionIndex(operands);
    // One word that expands to several can hold the text and its signal: trap "${args[@]}", trap {'rm -rf x',EXIT}.
    if (argWords.slice(0, at === -1 ? argWords.length : at + 1).some((word) => word.canSplit || word.expanded)) return UNREADABLE_LABEL;
    if (at === -1) return null;
    // A plain variable in the text is read as written, so `trap "kill $pid" EXIT` is not asked about. Any other expansion can add commands to the
    // text (${x:+; rm -rf y}). A substitution is not read here either: its commands are segments already, and a nest would be read twice at every level.
    const { value, dynamic } = argWords[at];
    if (value === null || (dynamic && /[$`]|[<>]\(/.test(value.replace(/\$(?:\w+|[!$?#]|\{\w+\})/g, '')))) return UNREADABLE_LABEL;
    return classifyText(value, heredocs, depth + 1, fdInputs);
  }
  if (SQL_CLIENTS.has(name)) {
    // An ANSI-C SQL text that does not decode (a \n or a \t), or an expansion, is unreadable: its text is not the one the client gets.
    if (argWords.some((word) => word.value === null || word.dynamic || word.expanded)) return UNREADABLE_LABEL;
    if (heredocs.some((text) => text.includes(UNDECODED))) return UNREADABLE_LABEL;
    for (const text of [...argWords.map(readValue), ...heredocs]) {
      const label = sqlLabel(text, name);
      if (label) return label;
    }
    return xargs ? UNREADABLE_LABEL : null;
  }
  if (SHELL_NAMES.has(name)) {
    const shellTokens = [name, ...argWords.map((word) => (word.value === null || word.dynamic || word.expanded ? UNDECODED : word.value))];
    const spec = SHELL_OPTIONS.get(name) ?? POSIX_SHELL_OPTIONS;
    const command = { index: 0, executable: name, xargs, replace };
    let scripted = false;
    let readsStdin = false;
    let descriptor = null;
    for (const nextValue of spec.readings) {
      const reading = readShellOptions(command, shellTokens, spec, nextValue);
      scripted ||= reading.scripted;
      readsStdin ||= reading.readsStdin;
      if (reading.descriptor !== null && reading.descriptor !== undefined) descriptor = reading.descriptor;
      for (const text of reading.texts) {
        if (text.includes(UNDECODED) || text.includes(INPUT_TEXT)) return UNREADABLE_LABEL;
        const label = classifyText(text, heredocs, depth + 1, fdInputs);
        if (label) return label;
      }
    }
    if (xargs && !scripted) return UNREADABLE_LABEL;
    if (readsStdin) {
      for (const text of heredocs) {
        if (text.includes(UNDECODED)) return UNREADABLE_LABEL;
        const label = classifyText(text, [], depth + 1, fdInputs);
        if (label) return label;
      }
    }
    if (descriptor !== null && descriptor !== '0') {
      const texts = fdInputs.get(descriptor);
      if (texts === undefined) return UNREADABLE_LABEL;
      for (const text of texts) {
        if (text.includes(UNDECODED) || text.includes(INPUT_TEXT)) return UNREADABLE_LABEL;
        const label = classifyText(text, heredocs, depth + 1, fdInputs);
        if (label) return label;
      }
    }
    return null;
  }
  return null;
}

function hasDynamicParts(parts) {
  let dynamic = false;
  walkParts(parts, (part) => {
    if (DYNAMIC_KINDS.has(part.kind)) dynamic = true;
  });
  return dynamic;
}

// Bash delivers an unquoted here-document after removing line continuations and the backslash escapes of \\, $ and `; a quoted
// here-document is literal. Expansions in an unquoted body are not known before it runs and are marked unreadable for SQL checks.
function normalizeHeredoc(doc) {
  if (doc.quoted || !doc.body) return doc.body;
  let text = '';
  for (let index = 0; index < doc.body.length; index += 1) {
    const char = doc.body[index];
    if (char === '\\' && index + 1 < doc.body.length) {
      const next = doc.body[index + 1];
      if (next === '\n') {
        index += 1;
        continue;
      }
      if (next === '\r' && doc.body[index + 2] === '\n') {
        index += 2;
        continue;
      }
      if (next === '\\' || next === '$' || next === '`') {
        text += next;
        index += 1;
        continue;
      }
    }
    text += char;
  }
  if (doc.parts && hasDynamicParts(doc.parts)) text += UNDECODED;
  return text;
}

// The label of a Bash command that the careful mode asks before running (a recursive rm, a forced git push, reset or clean,
// an SQL statement that drops, truncates or deletes without WHERE, and the same inside a shell's -c text or a command
// substitution), or null. A command the tokenizer cannot read, or with an expansion in a command name, is asked as well.
function classifyText(command, inheritedHeredocs, depth = 0, inheritedFds = new Map()) {
  if (depth > MAX_NESTING) return UNREADABLE_LABEL;
  const parsed = tokenizeBash(command);
  if (parsed.errors.length > 0) return UNREADABLE_LABEL;
  const heredocs = [...inheritedHeredocs];
  const fdInputs = new Map();
  for (const [fd, texts] of inheritedFds) fdInputs.set(fd, [...texts]);
  const segments = collectSegments(parsed.tokens, command, [], heredocs, fdInputs);
  const fdOfHeredoc = (tokens, redirStart) => {
    for (const token of tokens) {
      if (token.type === 'redir' && token.start === redirStart) return token.fd ?? '0';
    }
    return '0';
  };
  const addHeredoc = (doc, fd = '0') => {
    const body = normalizeHeredoc(doc);
    heredocs.push(body);
    const texts = fdInputs.get(fd);
    if (texts) texts.push(body);
    else fdInputs.set(fd, [body]);
    // A quoted here-document is inert; an unquoted one runs its substitutions while it is expanded.
    if (!doc.quoted && doc.parts) walkParts(doc.parts, collectPart);
  };
  const collectPart = (part) => {
    // A backtick substitution keeps its own here-documents on the part, not on the outer token list.
    if (part.heredocs) for (const doc of part.heredocs) addHeredoc(doc, part.tokens ? fdOfHeredoc(part.tokens, doc.redirStart) : '0');
    if (!part.tokens) return;
    const text = part.kind === 'backtick' ? part.text.replace(/\\([`\\$])/g, '$1') : command;
    collectSegments(part.tokens, text, segments, heredocs, fdInputs);
  };
  walkBashParts(parsed.tokens, collectPart);
  for (const doc of parsed.heredocs) addHeredoc(doc, fdOfHeredoc(parsed.tokens, doc.redirStart));
  for (const words of segments) {
    const label = classify(words, heredocs, depth, fdInputs);
    if (label) return label;
  }
  return null;
}

export function carefulLabel(command) {
  return classifyText(command, []);
}
