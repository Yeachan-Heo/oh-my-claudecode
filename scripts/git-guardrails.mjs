#!/usr/bin/env node

/**
 * PreToolUse Hook: git guardrails.
 *
 * Blocks destructive git operations from agent-driven Bash calls with an
 * authority message. Two ways on:
 *   - OMC_GIT_GUARDRAILS=1                    (always on, any session)
 *   - an active unattended mode (ralph, autopilot, team, ultragoal)
 *     discovered from the mode state files    (dark-run default)
 * OMC_GIT_GUARDRAILS=0 always wins over both. Without either, the hook
 * exits silently.
 *
 * Blocked operations (exit code 2, stderr shown to the model):
 *   git push                      - publishing history is not an agent decision
 *   git reset --hard              - destroys uncommitted work
 *   git clean -f / --force        - destroys untracked files
 *   git branch -D                 - force-deletes a branch
 *   git checkout/restore .        - discards working-tree changes
 *   omc checkpoint rollback --force - restores the tree and removes files made after the checkpoint
 *   omc graph approvals decide --rollback ID --force - the same rollback, after a denial
 *   omc undo                      - resets HEAD (a rollback of the last commit)
 *
 * A guardrail must bite to count: feed it a planted violation and watch it
 * block before trusting it in a session (see refit's landing rule).
 */

import process from 'node:process';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { readStdin } from './lib/stdin.mjs';
import { resolveSessionStatePathsForHook } from './lib/state-root.mjs';
import {
  preserveBranchTips,
  preserveDirtyWorktree,
  preserveMaxBytesFromEnv,
  preserveModeFromEnv,
} from './lib/preserve-worktree.mjs';
import { ansiValue, tokenizeBash, walkBashParts, walkParts, wordValue } from './lib/shell-parse.mjs';
import { GIT_WRAPPERS, longOption, wrapperTakesValue } from './lib/shell-wrappers.mjs';

const LABELS = {
  push: 'git push',
  hardReset: 'git reset --hard',
  clean: 'git clean -f',
  forceDelete: 'git branch -D',
  checkout: 'git checkout . (working-tree discard)',
  restore: 'git restore . (working-tree discard)',
  omcRollback: 'omc checkpoint rollback --force',
  omcUndo: 'omc undo',
};

// The mark of a $'...' part whose escapes do not decode (ansiValue gives null): bash may read any text there, so the value of the word
// is unknown. The checks that need such a word refuse it with UNDECODED_LABEL; a NUL in the source text is refused the same way.
const UNDECODED = '\u0000';
// A shell text that the input of xargs or parallel completes: the words of the text are not known, so it is refused.
const INPUT_TEXT = '\u0001';
// The executables of the wrappers whose words are scanned (SCANNED) or read by parallelLabel (PARALLEL): not names of commands.
const SCANNED = '\u0002scan';
const PARALLEL = '\u0002parallel';
const SHELL_NAMES = new Set(['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh', 'mksh', 'rbash', 'yash', 'fish', 'csh', 'tcsh']);
// The names of the omc command: the bin names of this package (package.json bin).
const OMC_NAMES = new Set(['omc', 'oh-my-claudecode', 'omc-cli']);
// The options of npx that take a value as the next word: the package to install (-p, --package) and the npm options of the run (registry, workspace,
// prefix, cache). npx -c TEXT is read as a shell text (commandStart).
const NPX_VALUE_OPTIONS = new Set(['-p', '--package', '-w', '--workspace', '--registry', '--prefix', '--cache']);
// The package runners run a package's command after their options: npx and bunx directly; npm exec, pnpm dlx and yarn dlx after their subcommand word.
const PACKAGE_RUNNERS = new Map([['npx', null], ['bunx', null], ['npm', 'exec'], ['pnpm', 'dlx'], ['yarn', 'dlx']]);
// node and bun run a script as their first word after their options. The plugin-only installs run the bridge and the bin of this package that way
// (skills document `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs`). The options of node that take a value as the next word are listed; bun run takes the script after its word.
const SCRIPT_RUNTIMES = new Set(['node', 'bun']);
const RUNTIME_VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--input-type']);
// The script of the omc command in a plugin-only install: the bridge (bridge/cli.cjs) and the bin (bin/oh-my-claudecode.js) of this package.
const OMC_SCRIPT = /(^|[\\/])(bridge[\\/]cli\.cjs|bin[\\/]oh-my-claudecode\.js)$/i;
// A positional parameter ($0, $1, $@, $*, ${1}, ${@}...): its value is a word after the shell text, or the input of xargs.
const POSITIONAL = /\$(?:[0-9@*]|\{[0-9@*])/;
// The options of the shells the guard reads (readShellOptions). script: the letter whose value is the shell text (-c). init: the letter whose value fish
// runs before its script (fish -C), or null. textRest: the rest of a script or init word is its text too (fish -cTEXT, -CTEXT). value: the letters that take
// a value: the rest of their word, or the next word when the rest is empty. valueRest: the letters whose value is only the rest of their word (csh -DFOO,
// never the next word). readings: how a value letter is read. true: it takes the next word even when more letters follow in its word (bash, dash, sh and rbash:
// -oc pipefail takes pipefail, and c is still read). false: it takes the rest of its word, as getopt does. The shells whose -o form is not checked on a live shell (ash, ksh,
// mksh, zsh, yash) are read both ways. scriptLong and initLong: the long options whose value is shell text; valueLong: the long options whose value is not text. --command is
// read as the script in every shell, bash does not take it: the conservative reading. optionsAfterScript: the options go on after the script (fish
// reads every -c and -C up to the first word that is not an option); the POSIX shells stop at the script. None of these lists is checked on a live shell.
// Narrowing against the earlier reading (d6d092d48), which read the word after -oc as the script and skipped the -o values of csh, tcsh and fish: bash and
// dash reject -oc with an invalid option name, so the text after it does not run (-co is the same reading, not probed); the other shells and the value
// options are listed in PR-OPIS.
const POSIX_SHELL_OPTIONS = {
  script: 'c', init: null, textRest: false, value: 'oO', valueRest: '', readings: [true], optionsAfterScript: false,
  scriptLong: ['--command'], initLong: [], valueLong: ['--rcfile', '--init-file'],
};
const BOTH_FORMS_SHELL_OPTIONS = { ...POSIX_SHELL_OPTIONS, readings: [true, false] };
// csh and tcsh: -o and -O are no value letters; -D takes the rest of its word (tcsh -DFOO -c TEXT), and no next word.
const CSH_SHELL_OPTIONS = { ...POSIX_SHELL_OPTIONS, value: '', valueRest: 'D', readings: [false], valueLong: [] };
// fish: -d, -D, -o, -p and -f take a value that is not text (-d, -o, -p, -f are on the manual page; -D and --debug-stack-frames are not, and are read as
// value options: the conservative reading). fish also parses its options after -c: it reads every -c and -C text up to the first word that is not an option.
const FISH_SHELL_OPTIONS = {
  script: 'c', init: 'C', textRest: true, value: 'dDfop', valueRest: '', readings: [false], optionsAfterScript: true,
  scriptLong: ['--command'], initLong: ['--init-command'],
  valueLong: ['--debug', '--debug-output', '--debug-stack-frames', '--features', '--profile', '--profile-startup'],
};
const SHELL_OPTIONS = new Map([
  ['ash', BOTH_FORMS_SHELL_OPTIONS], ['ksh', BOTH_FORMS_SHELL_OPTIONS], ['mksh', BOTH_FORMS_SHELL_OPTIONS], ['zsh', BOTH_FORMS_SHELL_OPTIONS],
  ['yash', BOTH_FORMS_SHELL_OPTIONS], ['csh', CSH_SHELL_OPTIONS], ['tcsh', CSH_SHELL_OPTIONS], ['fish', FISH_SHELL_OPTIONS],
]);
// The command name of a word, as commandStart reads it: the last part of a path, in lower case.
const commandName = (word) => word.split(/[\\/]/).pop().toLowerCase();
// A word that holds git as a word of its own: git, git.exe, a path that ends in one of them, or git between characters that are not word characters
// (a column of a value that a split would make a word). A word that holds git as shell text is read as text (holdsGit).
const GIT_WORD = /(^|[^A-Za-z0-9_])git(?![A-Za-z0-9_])/i;
// The words a shell expands before parallel gets them (command words): a variable, a substitution, a glob, a tilde, a brace list. A replacement string such
// as {} or {1} is not a brace list.
const EXPANDED_COMMAND = /^~|[$`*?[]|\{[^{}]*(,|\.\.)[^{}]*\}/;
// The same for a source value, where a brace is expanded too.
const EXPANDED_VALUE = /^~|[$`*?[{}]/;
// A source the guard does not read: the file form (::::), a file or a stream read as the input (-a in a short cluster, --arg-file, --pipe, --pipepart,
// --spreadstdin), or the separator that --arg-sep gives, which is not read here (its prefixes count).
const UNKNOWN_SOURCE = /^::::|^-[^-]*a|^--(a|pi|sp)/i;
// A word that runs its operands as a command or as a shell text: a shell, a wrapper, or one of the builtins that run their words.
const runsText = (word) =>
  SHELL_NAMES.has(commandName(word)) || Object.hasOwn(GIT_WRAPPERS, commandName(word)) || ['eval', 'exec', 'command', 'builtin'].includes(commandName(word));
// A separator of the sources: ::: and :::+, and the file form ::::, which begins with the same three colons.
const isSeparator = (word) => word.startsWith(':::');
// A number is the value of an option (-j 4, -l 0.5), not a word of the command.
const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)$/;
// A word that can be the command of a call: not a separator, not an option, and not a number.
const isCommandWord = (word) => !isSeparator(word) && !word.startsWith('-') && !NUMBER.test(word);
// A brace word alone: a replacement string (or the default {}) that is a value of the call, not part of a name.
const BRACE_ONLY = /^(\{[^{}]*\})+$/;
// Long options that define a replacement string. A prefix of one of them counts too (getopt reads a unique prefix as the option it abbreviates).
const REPLACEMENT_LONG = ['replace', 'rpl', 'er', 'extensionreplace', 'bnr', 'basenamereplace', 'dnr', 'dirnamereplace', 'bner', 'basenameextensionreplace', 'seqreplace', 'slotreplace', 'parens'];

const GUARDED_MODES = ['ralph', 'autopilot', 'team', 'ultragoal'];

function guardMessage(label, activeMode) {
  const lines = [
    `Git guardrail: blocked "${label}".`,
    'You do not have authority for this operation - it destroys or publishes state the user owns.',
  ];
  if (activeMode) {
    lines.push(
      `Guardrails are on by default while an unattended ${activeMode} run is active; set OMC_GIT_GUARDRAILS=0 to opt out, or ask the user to run this command.`,
    );
  } else {
    lines.push(
      'Ask the user to run it themselves, or to explicitly approve it by setting OMC_GIT_GUARDRAILS=0 for this session.',
    );
  }
  return lines.join('\n');
}

function commandFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const toolInput = payload.tool_input;
  if (!toolInput || typeof toolInput !== 'object') return '';
  return typeof toolInput.command === 'string' ? toolInput.command : '';
}

async function activeUnattendedMode(directory, sessionId) {
  if (!sessionId) return null;

  for (const mode of GUARDED_MODES) {
    try {
      const { readPath, writePath } = await resolveSessionStatePathsForHook(
        directory,
        mode,
        sessionId,
      );
      if (!readPath || !existsSync(readPath)) continue;
      const state = JSON.parse(readFileSync(readPath, 'utf8'));
      if (!state || state.active !== true) continue;

      const stateSessionId = state.session_id ?? state.sessionId;
      if (stateSessionId && stateSessionId !== sessionId) continue;
      if (readPath !== writePath && stateSessionId !== sessionId) {
        continue;
      }
      return mode;
    } catch {
      // Unreadable or malformed state must not block a tool call.
    }
  }
  return null;
}

function backtickEnd(source, start) {
  for (let index = start + 1; index < source.length; index += 1) {
    if (source[index] === '\\') {
      index += 1;
    } else if (source[index] === '`') {
      return index;
    }
  }
  return -1;
}

function commandSubstitutionEnd(source, openingParen) {
  let depth = 1;
  let quote = null;

  for (let index = openingParen + 1; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      if (char === '\\') {
        index += 1;
      } else if (char === '"') {
        quote = null;
      } else if (char === '$' && next === '(') {
        depth += 1;
        index += 1;
      }
      continue;
    }

    if (char === '\\') {
      index += 1;
    } else if (char === "'") {
      quote = "'";
    } else if (char === '"') {
      quote = '"';
    } else if (char === '`') {
      const end = backtickEnd(source, index);
      if (end !== -1) index = end;
    } else if (char === '$' && next === '(') {
      depth += 1;
      index += 1;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  return -1;
}

function shellCommands(source) {
  // Split shell command lists while keeping quoted arguments inside their word.
  const commands = [];
  const nestedSources = [];
  let words = [];
  let word = '';
  let wordStarted = false;
  let quote = null;
  // Set when a $( or a backtick cannot be closed here. An apostrophe in a here-document body does that: bash reads the body as
  // data, this scan does not, so the text after the point is read as text, and no more substitutions are taken from it. The
  // second detector reads them, and it reads a quoted body as data.
  let unclosed = false;

  const flushWord = () => {
    if (!wordStarted) return;
    words.push(word);
    word = '';
    wordStarted = false;
  };
  const flushCommand = () => {
    flushWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];

    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }

    if (quote === '"') {
      if (char === '\\' && next !== undefined) {
        word += next;
        i += 1;
      } else if (char === '$' && next === '(') {
        const end = unclosed ? -1 : commandSubstitutionEnd(source, i + 1);
        if (end !== -1) {
          nestedSources.push(source.slice(i + 2, end));
          wordStarted = true;
          i = end;
        } else {
          unclosed = true;
          word += char;
        }
      } else if (char === '`') {
        const end = unclosed ? -1 : backtickEnd(source, i);
        if (end !== -1) {
          nestedSources.push(source.slice(i + 1, end));
          wordStarted = true;
          i = end;
        } else {
          unclosed = true;
          word += char;
        }
      } else if (char === '"') {
        quote = null;
      } else {
        word += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      wordStarted = true;
    } else if (char === '\\' && next !== undefined) {
      if (next !== '\n') {
        word += next;
        wordStarted = true;
      }
      i += 1;
    } else if (char === '$' && next === '(') {
      const end = unclosed ? -1 : commandSubstitutionEnd(source, i + 1);
      if (end !== -1) {
        nestedSources.push(source.slice(i + 2, end));
        wordStarted = true;
        i = end;
      } else {
        unclosed = true;
        word += char;
        wordStarted = true;
      }
    } else if (char === '`') {
      const end = unclosed ? -1 : backtickEnd(source, i);
      if (end !== -1) {
        nestedSources.push(source.slice(i + 1, end));
        wordStarted = true;
        i = end;
      } else {
        unclosed = true;
        word += char;
        wordStarted = true;
      }
    } else if (char === '#' && !wordStarted) {
      while (i < source.length && source[i] !== '\n') i += 1;
      flushCommand();
    } else if (char === '\n' || char === ';' || char === '|' || char === '&') {
      flushCommand();
      if ((char === '|' || char === '&') && next === char) i += 1;
    } else if (char === '(' || char === ')') {
      flushCommand();
    } else if (/\s/.test(char)) {
      flushWord();
    } else {
      word += char;
      wordStarted = true;
    }
  }

  flushCommand();
  for (const nestedSource of nestedSources) {
    commands.push(...shellCommands(nestedSource));
  }
  return commands;
}

// What the option word a of a wrapper does with the word after it: { text, attached } when a takes a value (text: the value is shell text;
// attached: the value is the rest of the word, null when it is the next word), undefined for any other word.
function wrapperOption(spec, a) {
  if (!a.startsWith('-')) return undefined;
  if (a.startsWith('--')) {
    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    const attached = eq === -1 ? null : a.slice(eq + 1);
    if (wrapperTakesValue(spec.text ?? [], name)) return { text: true, attached };
    if (wrapperTakesValue(spec.val, name)) return { text: false, attached };
    return undefined;
  }
  // A cluster of short options: the first letter that takes a value takes the rest of the word, or the next word when it ends the cluster.
  // An optional-value letter (xargs -l, -e, -i; script -t) ends the scan without a value.
  for (let k = 1; k < a.length; k += 1) {
    const flag = `-${a[k]}`;
    const text = spec.text?.includes(flag) ?? false;
    if (text || spec.val.includes(flag)) return { text, attached: k < a.length - 1 ? a.slice(k + 1) : null };
    if (spec.opt?.includes(a[k])) return undefined;
  }
  return undefined;
}

const isAssignment = (word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
const shellWord = (word) => `'${word.replace(/'/g, "'\\''")}'`;
const joinTexts = (first, second) => (first === undefined ? second : `${first}\n${second}`);
// The text env -S splits: a backslash and an underscore is a separator of arguments (the same reading as the /dev guard).
const envSplitText = (text) => text.replace(/\\(.)/gs, (pair, c) => (c === '_' ? ' ' : pair));

// The shell text a text option runs: its value. For env -S the words after the option are the words env runs after the text, so they are
// quoted and added to it, each one kept as one word.
function wrapperText(name, tokens, i, option) {
  const value = option.attached ?? tokens[i + 1] ?? '';
  if (name !== 'env') return value;
  const rest = tokens.slice(option.attached === null ? i + 2 : i + 1).map(shellWord);
  return ['env', envSplitText(value), ...rest].join(' ');
}

// The replace string of xargs for the option word a: -I STR (the rest of the word, or the next word: next), -i[STR] and --replace[=STR] (STR is {} when
// none is given). An unambiguous prefix of --replace (--rep=@) is that option too, as getopt_long reads it. Undefined when a is not one of them.
function replaceOption(spec, a, next) {
  if (a.startsWith('--')) {
    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    if (name.length < 3 || !'--replace'.startsWith(name)) return undefined;
    return eq === -1 ? '{}' : a.slice(eq + 1);
  }
  for (let k = 1; k < a.length; k += 1) {
    if (a[k] === 'I') return k < a.length - 1 ? a.slice(k + 1) : (next ?? '');
    if (a[k] === 'i') return k < a.length - 1 ? a.slice(k + 1) : '{}';
    if (spec.val.includes(`-${a[k]}`)) return undefined; // the letter takes a value: the rest of the word is that value
  }
  return undefined;
}

// True for an option word that makes the words after the options a shell text (sudo -s, -i, --login, --shell): sudo joins them for the shell.
function shellOption(spec, a) {
  if (!spec.shell || !a.startsWith('-')) return false;
  if (a.startsWith('--')) return spec.shell.includes(a.split('=')[0]);
  for (let k = 1; k < a.length; k += 1) {
    if (spec.shell.includes(`-${a[k]}`)) return true;
    if (spec.val.includes(`-${a[k]}`)) return false; // the letter takes a value: the rest of the word is that value
  }
  return false;
}

// A word that holds the replace string of xargs (the default {} too) is the input, not the command: what runs is not known.
const isReplaced = (word, replace) => word.includes('{') || (replace !== undefined && word.includes(replace));

// The wrapper at tokens[at] is skipped with its options and the operands before its command. The result: { index } of the word its command
// starts at; { text } for the shell text it runs (a text option, the words of watch); { lookup } for command -v and -V, which run nothing;
// { undecoded } for an option word that does not decode, since it may be an option the guard cannot read.
function skipWrapper(tokens, at, name, spec) {
  let i = at + 1;
  let lookup = false;
  let shell = false;
  let replace;
  for (; i < tokens.length; i += 1) {
    const a = tokens[i];
    if (a.includes(UNDECODED)) return { undecoded: true };
    if (a === '--') {
      i += 1;
      break;
    }
    if (spec.assign && isAssignment(a)) continue;
    if (!a.startsWith('-') || (a === '-' && name !== 'env')) break;
    if (name === 'command' && /^-[a-z]*[vV]/.test(a)) lookup = true;
    if (spec.replace) replace = replaceOption(spec, a, tokens[i + 1]) ?? replace;
    if (shellOption(spec, a)) shell = true;
    const option = wrapperOption(spec, a);
    if (option?.text) return { index: tokens.length, text: wrapperText(name, tokens, i, option) };
    if (option?.attached === null) i += 1;
  }
  if (lookup) return { lookup: true };
  if (spec.joined) return { index: tokens.length, text: tokens.slice(i).join(' ') };
  // sudo -s, -i, --login and --shell run the words after their options as a shell text, joined as sudo joins them.
  if (shell) return i < tokens.length ? { index: tokens.length, text: tokens.slice(i).join(' ') } : { index: tokens.length };
  // flock, script and su take their text option after their operands too (`flock FILE -c TEXT`): the options after the operands are read, and
  // the scan stops at the first word that is not an option, which starts the command.
  if (spec.text && name !== 'env') {
    for (let j = i + (spec.skip ?? 0); j < tokens.length && tokens[j].startsWith('-') && tokens[j] !== '--'; j += 1) {
      const option = wrapperOption(spec, tokens[j]);
      if (option?.text) return { index: tokens.length, text: wrapperText(name, tokens, j, option) };
      if (option?.attached === null) j += 1;
    }
  }
  return { index: i + (spec.skip ?? 0), replace };
}

// The index of the first word after the options that start at `from`: an option of NPX_VALUE_OPTIONS takes the next word as its value.
function skipRunnerOptions(tokens, from) {
  let next = from;
  while (next < tokens.length && tokens[next].startsWith('-')) next += NPX_VALUE_OPTIONS.has(tokens[next]) ? 2 : 1;
  return next;
}

// The default {} is always a replace string: under xargs, a word with it is the input.
function commandStart(tokens) {
  let index = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? '')) index += 1;
  while (
    ['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!'].includes(
      tokens[index],
    )
  ) {
    index += 1;
  }

  let xargs = false;
  let wrapped = false; // a wrapper ran before the command: under xargs its operands can be the input, so the command it runs is not known
  let text; // the shell text the wrappers run, when they run one
  let replace; // the replace string of xargs (-I, -i, --replace), when one is given
  while (index < tokens.length) {
    if (tokens[index].includes(UNDECODED)) return { executable: UNDECODED, index };
    // Under xargs the words of the input are arguments of the command, and a replace string can be its command word: what runs is unknown.
    if (xargs && isReplaced(tokens[index], replace)) return { executable: 'xargs', index, label: XARGS_LABEL };
    const executable = tokens[index].split(/[\\/]/).pop().toLowerCase();
    if (executable === 'git' || executable === 'git.exe')
      return { executable: 'git', index, xargs, text, replace };

    // A package runner runs its package's command after its options: `npx omc undo`, `npx -p oh-my-claude-sisyphus omc undo`, `npm exec -- omc undo`.
    // `npx -c TEXT` runs TEXT as a shell text.
    if (PACKAGE_RUNNERS.has(executable)) {
      const subcommand = PACKAGE_RUNNERS.get(executable);
      let next = index + 1;
      if (subcommand !== null) {
        next = skipRunnerOptions(tokens, next);
        if (tokens[next] !== subcommand) return { executable, index, xargs, text, replace };
        next += 1;
      }
      while (next < tokens.length && tokens[next].startsWith('-')) {
        if (tokens[next] === '-c' || tokens[next] === '--call' || tokens[next].startsWith('--call=')) {
          const call = tokens[next].startsWith('--call=') ? tokens[next].slice('--call='.length) : tokens.slice(next + 1).join(' ');
          // Under xargs the input is appended to the text, so what runs is not known.
          if (xargs) return { executable: 'xargs', index, label: XARGS_LABEL };
          return { executable: 'text', index: tokens.length, text: joinTexts(text, call) };
        }
        next += NPX_VALUE_OPTIONS.has(tokens[next]) ? 2 : 1;
      }
      if (!OMC_NAMES.has(commandName(tokens[next] ?? ''))) return { executable, index, xargs, text, replace };
      index = next;
      continue;
    }

    // node and bun run a script: the bridge or the bin of this package is the omc command, and its words are read by omcInvocation.
    if (SCRIPT_RUNTIMES.has(executable)) {
      let next = index + 1;
      while (next < tokens.length && tokens[next].startsWith('-')) next += RUNTIME_VALUE_OPTIONS.has(tokens[next]) ? 2 : 1;
      if (executable === 'bun' && tokens[next] === 'run') next += 1;
      if (next < tokens.length && tokens[next].includes(UNDECODED)) return { executable: UNDECODED, index: next };
      if (next < tokens.length && OMC_SCRIPT.test(tokens[next])) return { executable: 'omc', index: next, xargs, replace };
      return { executable, index, xargs, text, replace };
    }

    // The omc command: its words are read by omcInvocation (gitInvocation).
    if (OMC_NAMES.has(executable)) return { executable: 'omc', index, xargs, replace };

    // A brace group runs its commands, so its first word is the command: `{ git push; }`, `time { git push; }`.
    if (executable === '{') {
      index += 1;
      continue;
    }

    // A function definition runs its body when it is called, so the body is read as a command: `function f { git push; }`.
    if (executable === 'function') {
      index += 2;
      continue;
    }

    // coproc NAME { ...; } runs the group in the background: NAME is not a command.
    if (executable === 'coproc' && tokens[index + 2] === '{') {
      index += 2;
      continue;
    }

    // eval runs its words as a shell text, joined with a blank: `eval 'git push'`.
    if (executable === 'eval') {
      if (xargs) return { executable: 'xargs', index, label: XARGS_LABEL }; // the input is joined into the text that eval runs
      const words = tokens.slice(index + 1);
      if (words[0] === '--') words.shift();
      text = joinTexts(text, words.join(' '));
      break;
    }

    const spec = Object.hasOwn(GIT_WRAPPERS, executable) ? GIT_WRAPPERS[executable] : null;
    if (!spec) return { executable, index, xargs, text, replace };
    if (spec.parallel) return { executable: PARALLEL, index: index + 1, text };
    // The words of a scanned wrapper are read by scanLabel. Under xargs its words can be the input: the command it runs is not known.
    if (spec.scan) return xargs ? { executable: 'xargs', index, label: XARGS_LABEL } : { executable: SCANNED, index: index + 1, text };
    if (spec.input) xargs = true;
    else if (xargs) wrapped = true;
    const skipped = skipWrapper(tokens, index, executable, spec);
    if (skipped.undecoded) return { executable: UNDECODED, index };
    if (skipped.lookup) return null;
    if (skipped.text !== undefined) {
      // Under xargs the input is appended to the shell text that the wrapper runs (its words are joined): what runs is not known.
      if (xargs) return { executable: 'xargs', index, label: XARGS_LABEL };
      text = joinTexts(text, skipped.text);
    }
    if (skipped.replace !== undefined) replace = skipped.replace;
    index = skipped.index;
  }

  // Under xargs a wrapper with no command after its options runs the input as its command: `xargs env`, `xargs timeout 5`.
  if (xargs && wrapped) return { executable: 'xargs', index: tokens.length, label: XARGS_LABEL };
  return text === undefined ? null : { executable: 'text', index: tokens.length, text };
}

// Git global options that take their value as the next word. Every other
// word before the subcommand that starts with "-" is a global option too
// (--no-pager, -P, --bare, --git-dir=<path>, -C<path>, ...), so it is
// skipped rather than taken for the subcommand.
const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--attr-source',
  '--shallow-file',
]);

// The commands git runs as builtins (git --list-cmds=builtins, git 2.47). git runs a builtin in place of an alias of the same name, and matches the name
// exactly. A subcommand that is not one of them may be an alias that a setting the guard cannot read defines (unreadableConfig). A name missing here is
// refused, never allowed, so the list only has to name the builtins that the guard may let through.
const GIT_BUILTINS = new Set(
  `add am annotate apply archive bisect blame branch bugreport bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout
  checkout--worker checkout-index cherry cherry-pick clean clone column commit commit-graph commit-tree config count-objects credential credential-cache
  credential-cache--daemon credential-store describe diagnose diff diff-files diff-index diff-tree difftool fast-export fast-import fetch fetch-pack
  fmt-merge-msg for-each-ref for-each-repo format-patch fsck fsck-objects fsmonitor--daemon gc get-tar-commit-id grep hash-object help hook index-pack
  init init-db interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base merge-file merge-index merge-ours
  merge-recursive merge-recursive-ours merge-recursive-theirs merge-subtree merge-tree mktag mktree multi-pack-index mv name-rev notes pack-objects
  pack-redundant pack-refs patch-id pickaxe prune prune-packed pull push range-diff read-tree rebase receive-pack reflog refs remote remote-ext remote-fd
  repack replace replay rerere reset restore rev-list rev-parse revert rm send-pack shortlog show show-branch show-index show-ref sparse-checkout stage
  stash status stripspace submodule--helper switch symbolic-ref tag unpack-file unpack-objects update-index update-ref update-server-info upload-archive
  upload-archive--writer upload-pack var verify-commit verify-pack verify-tag version whatchanged worktree write-tree`.split(/\s+/),
);

// inherited: the variables the text that holds this command assigns (the assignments of its other commands, an export before it). The alias lookup of a
// command that a scanning wrapper runs reads them too.
function gitInvocation(tokens, inherited = new Map()) {
  const command = commandStart(tokens);
  if (!command) return null;
  if (command.executable === UNDECODED) return { label: UNDECODED_LABEL };
  if (command.label) return { label: command.label };
  if (command.executable === SCANNED || command.executable === PARALLEL) {
    const label = command.executable === SCANNED ? scanLabel(tokens, command.index, inherited) : parallelLabel(tokens, command.index);
    return label ? { label } : null;
  }
  if (command.executable === 'omc') return omcInvocation(tokens, command);
  if (command.executable !== 'git') return null;
  let index = command.index + 1;
  // The directory options in the order git reads them: -C and --work-tree, each with its value.
  const chdirs = [];
  // The config settings in the order git reads them: { setting } for -c NAME=VALUE, { env } for --config-env NAME=VAR. aliasValues reads the aliases.
  const configs = [];

  while (index < tokens.length && tokens[index].startsWith('-')) {
    if (tokens[index].includes(UNDECODED)) return { label: UNDECODED_LABEL };
    if (GIT_GLOBAL_VALUE_OPTIONS.has(tokens[index])) {
      // Under xargs the value and the subcommand after it can be the input: `git -C` with the input `. push` is `git -C . push`.
      if (index + 1 >= tokens.length) return command.xargs ? { label: XARGS_LABEL } : null;
      if (tokens[index] === '-C' || tokens[index] === '--work-tree') chdirs.push(tokens[index + 1]);
      if (tokens[index] === '-c') configs.push({ setting: tokens[index + 1] });
      if (tokens[index] === '--config-env') configs.push({ env: tokens[index + 1] });
      index += 2;
    } else {
      if (tokens[index].startsWith('--work-tree=')) chdirs.push(tokens[index].slice('--work-tree='.length));
      if (tokens[index].startsWith('--config-env=')) configs.push({ env: tokens[index].slice('--config-env='.length) });
      index += 1;
    }
  }

  // Under xargs the subcommand can be a word of the input: without one of its own, or with a replace string, what runs is unknown.
  if (index >= tokens.length) return command.xargs ? { label: XARGS_LABEL } : null;
  if (tokens[index].includes(UNDECODED)) return { label: UNDECODED_LABEL };
  if (command.xargs && isReplaced(tokens[index], command.replace)) return { label: XARGS_LABEL };
  if (tokens[index] === GIT_ALIAS_UNKNOWN) return { label: ALIAS_LABEL };
  return { subcommand: tokens[index], args: tokens.slice(index + 1), xargs: command.xargs, chdirs, index, configs };
}

// The git aliases. git reads a subcommand that is not a builtin as an alias when its config defines alias.<subcommand>: a -c NAME=VALUE or a
// --config-env NAME=VAR option of the command, or the GIT_CONFIG_KEY_n and GIT_CONFIG_VALUE_n variables the command text assigns (a prefix, an env
// word, or an export). The alias runs its value in place of the subcommand, with the words after it. A value that starts with '!' is a shell text.
// A builtin of the same name wins in git, so the words as they stand are read too (expandGitAliases).

// The label of a git alias the guard cannot read: its value is unknown, the shell may expand it, or its chain is longer than GIT_ALIAS_DEPTH.
const ALIAS_LABEL = 'git alias to inspect';
// The subcommand that stands in for a refused alias. No git command has this word.
const GIT_ALIAS_UNKNOWN = '\u0003alias';
// The most expansions of one alias chain that are read. A longer chain is refused.
const GIT_ALIAS_DEPTH = 100;
// The words of an alias value as git splits them (split_cmdline): blanks separate words, and quotes and backslashes group and escape characters.
const ALIAS_WORD = /(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\])+/g;
const ALIAS_QUOTING = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g;
// A value the guard reads as it stands. The shell that runs git may expand a $ or a backtick in a value before git reads it, and the guard cannot tell
// a quoted $ from an unquoted one; an undecoded word is not known either. A value that is not set (null, a --config-env variable the command does not set) is unknown.
const knownAliasValue = (value) => value !== null && !value.includes(UNDECODED) && !/[$`]/.test(value);

// The words of an alias value, split as git splits them. Null when the value does not split cleanly (an unclosed quote, a trailing backslash) or has no word.
function splitAliasValue(value) {
  if (value.replace(ALIAS_WORD, '').trim() !== '') return null;
  const words = value.match(ALIAS_WORD);
  if (words === null) return null;
  return words.map((word) => word.replace(ALIAS_QUOTING, (_, single, double, escaped) => single ?? double?.replace(/\\([\s\S])/g, '$1') ?? escaped));
}

// The config a text writes or includes is marked here, as a pseudo-assignment: a git config write of an alias or an include, an include key of a setting,
// or a config file or home the text sets. A non-builtin subcommand of such a text may be an alias that a file the guard does not read defines, so it is refused
// (expandGitAliases). The name is not an environment variable.
const CONFIG_WRITTEN = '\u0003config';
const CONFIG_LOCATION_NAMES = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG', 'HOME', 'XDG_CONFIG_HOME'];
// The words of a command (or of a shell text, which is one word) that write an alias or an include with git config, or hold an include key. Whole words
// only: config-env and GIT_CONFIG_COUNT are not git config.
const writesConfig = (words) => {
  const text = words.join(' ');
  return /\binclude(?:if)?\./i.test(text) || (/(^|[^\w-])config($|[^\w-])/.test(text) && /\balias\./i.test(text));
};

// The variables a command text assigns: each NAME=value word of its commands (a prefix assignment, an env word, or an export). A name given more than once
// keeps every value, since the value in effect is not known. The values the text inherits (of the text a shell runs) come first.
function assignedValues(commands, inherited = new Map()) {
  const assigned = new Map(inherited);
  for (const words of commands) {
    for (const word of words) {
      if (!isAssignment(word)) continue;
      const eq = word.indexOf('=');
      const name = word.slice(0, eq);
      const value = word.slice(eq + 1);
      // The same assignment read twice (the words of a command, and again through the inherited assignments that hold them) is one value.
      const values = assigned.get(name) ?? [];
      if (!values.includes(value)) assigned.set(name, [...values, value]);
    }
  }
  if (commands.some((words) => writesConfig(words)) || CONFIG_LOCATION_NAMES.some((name) => assigned.has(name))) assigned.set(CONFIG_WRITTEN, ['']);
  return assigned;
}

// The aliases a git command defines, by lower-case name, each with its values: the -c and --config-env settings of the command, and each GIT_CONFIG_KEY_n
// with its GIT_CONFIG_VALUE_n that the command text assigns. Git reads an alias name without case, so alias.R defines r.
function aliasValues(invocation, assigned) {
  const aliases = new Map();
  const define = (key, values) => {
    const match = /^alias\.(.+)$/i.exec(key);
    if (match === null) return;
    const name = match[1].toLowerCase();
    aliases.set(name, [...(aliases.get(name) ?? []), ...values]);
  };
  for (const { setting, env } of invocation.configs) {
    if (setting !== undefined) {
      const eq = setting.indexOf('=');
      if (eq !== -1) define(setting.slice(0, eq), [setting.slice(eq + 1)]);
    } else {
      const eq = env.indexOf('=');
      if (eq !== -1) define(env.slice(0, eq), assigned.get(env.slice(eq + 1)) ?? [null]);
    }
  }
  for (const [name, keys] of assigned) {
    const number = /^GIT_CONFIG_KEY_(\d+)$/.exec(name)?.[1];
    if (number === undefined) continue;
    for (const key of keys) for (const value of assigned.get(`GIT_CONFIG_VALUE_${number}`) ?? []) define(key, [value]);
  }
  // GIT_CONFIG_PARAMETERS is the list of -c settings that git exports to the commands it runs (configParameterItems).
  for (const value of assigned.get('GIT_CONFIG_PARAMETERS') ?? []) {
    for (const item of configParameterItems(value) ?? []) {
      const eq = item.indexOf('=');
      if (eq !== -1) define(item.slice(0, eq), [item.slice(eq + 1)]);
    }
  }
  return aliases;
}

// The entries of GIT_CONFIG_PARAMETERS, as git writes them: each entry is a single-quoted key=value, a quote inside it is written '\'', and the entries
// are separated by blanks. Null when the text is not that form.
const GIT_PARAMETER = /'((?:[^']|'\\'')*)'/g;
function configParameterItems(text) {
  if (text.replace(GIT_PARAMETER, '').trim() !== '') return null;
  return [...text.matchAll(GIT_PARAMETER)].map(([, item]) => item.replaceAll("'\\''", "'"));
}

// A name a shell may change before git reads it: a $ or a backtick, or an undecoded word. The guard does not expand a name, so it cannot read it.
const unreadableName = (name) => name.includes(UNDECODED) || /[$`]/.test(name);

// Whether a setting that may define an alias cannot be read: a -c setting or a --config-env setting without '=' or with a name that unreadableName
// refuses; a GIT_CONFIG_KEY_n with such a name, or with no GIT_CONFIG_VALUE_n in the text (its value comes from outside the command); a GIT_CONFIG_PARAMETERS
// the guard cannot split into key=value entries, or with an entry that has no '=' or such a name.
function unreadableConfig(invocation, assigned) {
  for (const { setting, env } of invocation.configs) {
    const text = setting ?? env;
    const eq = text.indexOf('=');
    if (eq === -1 || unreadableName(text.slice(0, eq))) return true;
  }
  for (const [name, keys] of assigned) {
    const number = /^GIT_CONFIG_KEY_(\d+)$/.exec(name)?.[1];
    if (number === undefined) continue;
    if (keys.some(unreadableName) || !assigned.has(`GIT_CONFIG_VALUE_${number}`)) return true;
  }
  for (const value of assigned.get('GIT_CONFIG_PARAMETERS') ?? []) {
    const items = configParameterItems(value);
    if (items === null) return true;
    if (items.some((item) => item.indexOf('=') === -1 || unreadableName(item.slice(0, item.indexOf('='))))) return true;
  }
  return false;
}

// The commands the words of a git command may run: the words as they stand, then the command each alias of the subcommand expands to. The words
// as they stand come first, since a builtin of the same name runs in place of the alias.
function expandGitAliases(tokens, assigned, depth = 0) {
  const invocation = gitInvocation(tokens, assigned);
  if (!invocation || invocation.subcommand === undefined) return [tokens];
  // A setting this guard cannot read, or a config write of the text (CONFIG_WRITTEN), may define the subcommand as an alias. A builtin runs in place of an
  // alias, so only the other subcommands are refused.
  if (!GIT_BUILTINS.has(invocation.subcommand) && (assigned.has(CONFIG_WRITTEN) || unreadableConfig(invocation, assigned))) {
    return [tokens, unknownAlias(tokens, invocation)];
  }
  const aliases = aliasValues(invocation, assigned);
  const values = aliases.get(invocation.subcommand.toLowerCase());
  if (values === undefined) return [tokens];
  // git reads one value per alias name. Several values, which the command gives in more than one place, are not read: each of them would branch the chain.
  if (values.length > 1) return [tokens, unknownAlias(tokens, invocation)];
  return [tokens, ...expandAliasValue(tokens, invocation, values[0], aliases, assigned, depth)];
}

// The words of a git command with the mark of a refused alias in place of its subcommand (gitInvocation refuses them).
const unknownAlias = (tokens, invocation) => [...tokens.slice(0, invocation.index), GIT_ALIAS_UNKNOWN, ...tokens.slice(invocation.index + 1)];

// The commands one value of an alias runs. A value git splits into words replaces the subcommand, and the words after it stay. A '!' value is a shell
// text run with the words after the alias as its arguments: git passes its config on to the commands it runs, so every alias the command defines is
// exported to that text first.
function expandAliasValue(tokens, invocation, value, aliases, assigned, depth) {
  if (invocation.xargs || depth >= GIT_ALIAS_DEPTH || !knownAliasValue(value)) return [unknownAlias(tokens, invocation)];
  if (value.startsWith('!')) {
    const defined = [...aliases].flatMap(([name, values]) => values.map((known) => [name, known]));
    if (!defined.every(([, known]) => knownAliasValue(known))) return [unknownAlias(tokens, invocation)];
    const exported = defined.map(
      ([name, known], i) => `GIT_CONFIG_KEY_${i}=${shellWord(`alias.${name}`)} GIT_CONFIG_VALUE_${i}=${shellWord(known)}`,
    );
    const text = [value.slice(1), ...invocation.args.map(shellWord)].join(' ');
    return [['sh', '-c', `export GIT_CONFIG_COUNT=${defined.length} ${exported.join(' ')}; ${text}`]];
  }
  const words = splitAliasValue(value);
  if (words === null) return [unknownAlias(tokens, invocation)];
  return expandGitAliases([...tokens.slice(0, invocation.index), ...words, ...tokens.slice(invocation.index + 1)], assigned, depth + 1);
}

// The label of a git command read where a scanning wrapper finds it (scanLabel): the words as they stand, then each alias expansion, and the shell
// text a '!' alias runs.
function aliasedLabel(tokens, assigned) {
  const [original, ...expanded] = expandGitAliases(tokens, assigned);
  const label = destructiveLabel(original, assigned);
  if (label) return label;
  for (const words of expanded) {
    const expandedLabel = destructiveLabel(words, assigned) ?? shellLabel(words);
    if (expandedLabel) return expandedLabel;
  }
  return null;
}

// The omc command discards work in three forms: `checkpoint rollback --force` (it restores the tree and the index and removes the files made after the
// checkpoint; without --force the command itself refuses a dirty tree), `graph approvals decide ... --rollback ID --force` (the same rollback, run when a
// denial is recorded), and `undo`, which resets HEAD. The words after the command name decide it.
// Under xargs the input can add words to the command, so a form the input can complete is refused whatever its static words are.
function omcInvocation(tokens, command) {
  const args = tokens.slice(command.index + 1);
  if (command.xargs && args.some((arg) => isReplaced(arg, command.replace))) return { label: XARGS_LABEL };
  const [subcommand, action] = args;
  if (subcommand === undefined) return command.xargs ? { label: XARGS_LABEL } : null;
  if (subcommand.includes(UNDECODED)) return { label: UNDECODED_LABEL };
  if (subcommand === 'undo') return { label: LABELS.omcUndo };
  if (subcommand === 'graph') {
    if (action !== 'approvals' || args[2] !== 'decide') return null;
    if (args.some((arg) => arg.includes(UNDECODED))) return { label: UNDECODED_LABEL };
    const rollback = args.some((arg) => arg === '--rollback' || arg.startsWith('--rollback='));
    // Under xargs the input can add the rollback or its flag.
    return command.xargs || (rollback && args.includes('--force')) ? { label: LABELS.omcRollback } : null;
  }
  if (subcommand !== 'checkpoint') return null;
  if (action === undefined) return command.xargs ? { label: XARGS_LABEL } : null;
  if (action !== 'rollback') return action.includes(UNDECODED) ? { label: UNDECODED_LABEL } : null;
  if (args.some((arg) => arg.includes(UNDECODED))) return { label: UNDECODED_LABEL };
  // Without --force the rollback refuses a dirty tree itself; under xargs the input can add the flag.
  return command.xargs || args.includes('--force') ? { label: LABELS.omcRollback } : null;
}

// The words of a scanned wrapper (find, strace, su, ...): its options are not read, so every word is read where it stands, and every hit is read,
// not only the first. A git word starts a git command, a shell word starts its text, and any word that holds shell syntax is read as that text.
function scanLabel(tokens, from, inherited = new Map()) {
  // The assignments of the text (inherited) and of the scanning command itself: a git command the wrapper runs reads the aliases they define.
  const assigned = assignedValues([tokens], inherited);
  for (let j = from; j < tokens.length; j += 1) {
    const word = tokens[j];
    if (word.includes(UNDECODED)) return UNDECODED_LABEL;
    const name = word.split(/[\\/]/).pop().toLowerCase();
    // su, runuser and sg take the command text as --command=TEXT or -cTEXT (one word once the quotes are removed): that text is a shell text.
    const attached = /^--command=/.test(word) ? word.slice('--command='.length) : /^-c./.test(word) ? word.slice(2) : null;
    const label =
      (name === 'git' || name === 'git.exe' || name === 'npx' || OMC_NAMES.has(name) ? aliasedLabel(tokens.slice(j), assigned) : null) ??
      (SHELL_NAMES.has(name) ? shellLabel(tokens.slice(j), assigned) : null) ??
      parsedDestructiveLabel(word, undefined, assigned) ??
      (attached === null ? null : textLabel(attached, undefined, assigned));
    if (label) return label;
  }
  return null;
}

// parallel runs its command with the values of its sources appended, or with the values substituted for its replacement strings. Its options are not read:
// every word of the call counts. A word that holds git refuses the call whatever the command is (parallelLabel). The sources are read from the words: a source
// the guard does not read (::::, -a, --arg-file, --pipe, --arg-sep) makes the input unknown (parallelUnknownLabel).

// True when a word names git, or holds it as shell text: the word is decoded as the shell reads it (quotes, escapes, substitutions), and each word it decodes
// to is checked the same way. A word that decoding does not change is checked as it is.
function holdsGit(word) {
  if (GIT_WORD.test(word) || word.includes(UNDECODED)) return true;
  const parsed = tokenizeBash(word);
  return parsedSubcommands(word, parsed.tokens, parsed.heredocs).some((words) => words.some((w) => w !== word && holdsGit(w)));
}

// A word with replacement strings that make a name together: two of them (their values compose any text), or one whose fixed text a value completes to git:
// git in the fixed text, a text before the string that ends in g, gi or a slash (the value then begins with the rest), or a text after it that begins with t
// or it (the value then ends with the rest). A lone {} is the value itself, and the values are words of the call, which holdsGit reads.
function composesName(word) {
  const groups = word.match(/\{[^{}]*\}/g) ?? [];
  if (groups.length > 1) return true;
  if (groups.length === 0) return false;
  const [before, after] = word.split(/\{[^{}]*\}/);
  return /git|(\/|g|gi)$/i.test(before) || /git|^(t|it)/i.test(after);
}

// The replacement strings that the command of parallel defines before its words: the value attached to -I, -i or -kI (known), and whether a definition has its
// value apart from its word, or is a long option that defines one (unknown: any word of the command may hold the string).
function replacementDefinitions(command) {
  const known = [];
  let unknown = false;
  for (const word of command) {
    if (word.startsWith('--')) {
      const name = word.slice(2).split('=')[0].toLowerCase(); // getopt ignores the case of a long option
      if (name !== '' && REPLACEMENT_LONG.some((long) => long.startsWith(name))) unknown = true;
    } else if (/^-[^-]*?[Ii]/.test(word)) {
      const value = word.replace(/^-[^-]*?[Ii]/, '');
      if (value === '') unknown = true;
      else known.push(value);
    }
  }
  return { known, unknown };
}

// Whether the shell in a parallel command runs a -c text. A value option reads the word after it (bash --rcfile -c: -c is the rc file), so the options are
// read as readShellOptions reads them. A shell read both ways (ksh -oc) runs its text only when every reading finds one; otherwise it may run its input as
// its script file.
function shellHasScriptOption(command) {
  const index = command.findIndex((word) => SHELL_NAMES.has(commandName(word)));
  const executable = commandName(command[index]);
  const spec = SHELL_OPTIONS.get(executable) ?? POSIX_SHELL_OPTIONS;
  return spec.readings.every((nextValue) => readShellOptions({ index, executable, xargs: false }, command, spec, nextValue).scripted);
}

// parallel with the sources the guard reads (::: or :::+): each job is the command with one value of each source appended, or with the values substituted for
// the replacement strings. The command is the words before the first separator; the values are the words after it. A word of the command that a replacement
// string defines is replaced by the value, so its name is not read: refused. A plain word is read as it stands.
function parallelKnownLabel(words, command) {
  const head = command.find(isCommandWord);
  if (head === undefined || /[{}]/.test(head)) return INPUT_LABEL; // no command word, or a replacement string as the command: the values are the commands
  const { known, unknown } = replacementDefinitions(command);
  for (const word of command) {
    if (word.startsWith('-')) continue;
    if (EXPANDED_COMMAND.test(word) || composesName(word)) return INPUT_LABEL;
    if (unknown ? !BRACE_ONLY.test(word) : known.some((replace) => word.includes(replace))) return INPUT_LABEL;
  }
  // A shell with no -c runs its input as its script. A positional parameter of its text takes the words after it, so the values.
  if (command.some((word) => SHELL_NAMES.has(commandName(word)))) {
    if (!shellHasScriptOption(command)) return INPUT_LABEL;
    if (words.some((word) => POSITIONAL.test(word))) return INPUT_LABEL;
  }
  // A wrapper runs its values as a command: a value that names a wrapper or a shell, or that a shell expands, is the text or the command it runs. A replacement
  // in the command can put a value in the head too, after an option that takes a word of its own (-S host {}), so a value that names a shell or a wrapper refuses it.
  const values = words.slice(command.length).filter((word) => !isSeparator(word));
  if (command.some(runsText) && values.some((word) => runsText(word) || EXPANDED_VALUE.test(word))) return INPUT_LABEL;
  if (command.some((word) => /[{}]/.test(word)) && values.some(runsText)) return INPUT_LABEL;
  return null;
}

// parallel whose sources the guard does not read (::::, -a, --pipe, --arg-sep, or none at all): the input is appended to the command as arguments, or it is the
// command. So the first word must be the command: an option before it may take the input as its value (-a FILE gzip), and then the input is not known.
// A plain program (gzip, echo) that is not a replacement and runs no text gets the input as its arguments, and runs nothing else.
function parallelUnknownLabel(words) {
  const head = words[0];
  if (head === undefined || !isCommandWord(head)) return INPUT_LABEL; // the input is the command
  if (/[{}]/.test(head) || runsText(head) || EXPANDED_COMMAND.test(head) || composesName(head)) return INPUT_LABEL;
  return null;
}

// The label of a call of parallel. A word that holds git refuses the call (PARALLEL_LABEL), whichever word it is: the command, a value or an option. The
// environment (PARALLEL=, before parallel) and a profile (--profile, -J) set options the guard does not read: refused. A source the guard does not read makes
// the input unknown (parallelUnknownLabel).
function parallelLabel(tokens, from) {
  const words = tokens.slice(from);
  if (words.some((word) => word.includes(UNDECODED))) return UNDECODED_LABEL;
  if (words.some(holdsGit)) return PARALLEL_LABEL;
  if (tokens.slice(0, from - 1).some((word) => word.startsWith('PARALLEL=')) || words.some((word) => word.startsWith('--prof') || /^-[^-]*J/.test(word))) {
    return INPUT_LABEL;
  }
  const separator = words.findIndex(isSeparator);
  if (separator === -1 || words.some((word) => UNKNOWN_SOURCE.test(word))) return parallelUnknownLabel(words);
  return parallelKnownLabel(words, words.slice(0, separator));
}

// The label of a shell text read by a wrapper or a shell: the input decides it, an undecoded word cannot be read again, or it is read.
function textLabel(text, seen, inherited) {
  if (text.includes(INPUT_TEXT)) return INPUT_LABEL;
  if (text.includes(UNDECODED)) return UNDECODED_LABEL;
  return parsedDestructiveLabel(text, seen, inherited);
}

function shellLabel(tokens, inherited = new Map()) {
  const text = shellCommand(tokens);
  return text === null ? null : textLabel(text, undefined, inherited);
}

// The script of a shell's -c (the word after the option), or the text of its --command=TEXT: INPUT_TEXT when the input decides it. Under xargs, a
// script that uses the positional parameters or the replace string, or a script that is missing (the input is the script); otherwise, a script that
// uses the positional parameters while words follow it (followed: their values are those words). What runs is not known then, so it is refused.
function shellScript(command, script, followed) {
  if (script === undefined) return command.xargs ? INPUT_TEXT : null;
  const fromInput = command.xargs
    ? POSITIONAL.test(script) || (command.replace !== undefined && script.includes(command.replace))
    : POSITIONAL.test(script) && followed;
  return fromInput ? INPUT_TEXT : script;
}

// The shell text a command runs: the text of its wrappers (eval, env -S, a text option, watch) and the text of a shell's -c, joined with a
// newline; null when it runs no text.
function shellCommand(tokens) {
  const command = commandStart(tokens);
  if (!command) return null;
  const texts = command.text === undefined ? [] : [command.text];
  if (SHELL_NAMES.has(command.executable)) {
    const spec = SHELL_OPTIONS.get(command.executable) ?? POSIX_SHELL_OPTIONS;
    const readings = spec.readings.map((nextValue) => readShellOptions(command, tokens, spec, nextValue));
    for (const reading of readings) texts.push(...reading.texts);
    // Under xargs a shell with no script in any reading runs the input: its script, or the files it names (xargs sh, xargs bash -x, xargs bash file).
    if (command.xargs && !readings.some((reading) => reading.scripted)) texts.push(INPUT_TEXT);
  }
  return texts.length > 0 ? texts.join('\n') : null;
}

// Reads the options of a shell command from the words after its name: the script (the value of -c or --command), the text fish runs first (the value
// of -C or --init-command), and the values of the options that are skipped. nextValue: a value letter takes the next word even when more letters follow
// in its word (-oc pipefail); otherwise it takes the rest of its word, or the next word when the rest is empty. Returns the texts it found and whether a script decided them.
function readShellOptions(command, tokens, spec, nextValue) {
  const texts = [];
  let scripted = false; // the script has decided the text, or an undecoded word may stand for it
  const add = (text) => {
    if (text !== null) texts.push(text);
  };
  for (let index = command.index + 1; index < tokens.length; index += 1) {
    const option = tokens[index];
    if (option.includes(UNDECODED)) {
      texts.push(UNDECODED); // this word may be -c, or the script: the text that runs is not known
      scripted = true;
      break;
    }
    if (option === '--') continue;
    if (option.startsWith('--')) {
      // A long option takes its value after = or in the next word. The text of the script ends the options; the words after it are its positional
      // parameters. The text of an init option (fish --init-command) is read, and the options go on.
      const eq = option.indexOf('=');
      const name = eq === -1 ? option : option.slice(0, eq);
      const isScript = longOption(spec.scriptLong, name) !== undefined;
      if (isScript || longOption(spec.initLong, name) !== undefined) {
        const attached = eq === -1 ? undefined : option.slice(eq + 1);
        const valueIndex = attached === undefined ? index + 1 : index;
        add(shellScript(command, attached ?? tokens[valueIndex], valueIndex + 1 < tokens.length));
        if (attached === undefined) index += 1;
        if (isScript) {
          scripted = true;
          if (!spec.optionsAfterScript) break;
        }
      } else if (eq === -1 && longOption(spec.valueLong, name) !== undefined) {
        index += 1; // the value is the next word: bash --rcfile FILE -c TEXT
      }
      continue;
    }
    if (option[0] !== '-' && option[0] !== '+') break; // a word that is no option: the script file, or an argument of it
    // A short option cluster. The script letter takes the rest of its word as text too where the shell does (fish), otherwise the next word is the
    // script (bash -lc TEXT); a value letter follows nextValue.
    let scriptNext = false; // the script is the next word after the values of this cluster
    let ended = false; // a letter took the rest of the cluster as its value
    const letters = option.slice(1);
    for (let k = 0; k < letters.length && !ended; k += 1) {
      const letter = letters[k];
      const rest = letters.slice(k + 1);
      if (letter === spec.init || (spec.textRest && letter === spec.script)) {
        // fish -C TEXT runs TEXT before its script; fish -cTEXT is the script in the rest of its word.
        const valueIndex = rest === '' ? index + 1 : index;
        add(shellScript(command, rest === '' ? tokens[valueIndex] : rest, valueIndex + 1 < tokens.length));
        if (rest === '') index += 1;
        if (letter === spec.script) scripted = true;
        ended = true;
      } else if (letter === spec.script) {
        // The rest of a -c word is read as text too (conservative: dash rejects -c'...'), and the script is the next word.
        if (rest !== '') add(shellScript(command, rest, true));
        scriptNext = true;
      } else if (spec.value.includes(letter)) {
        if (nextValue) {
          index += 1; // -oc pipefail: pipefail is the value, and the letters after o are still read
        } else {
          if (rest === '') index += 1;
          ended = true;
        }
      } else if (spec.valueRest.includes(letter)) {
        ended = true; // csh -DFOO: the rest of the word is the value, and no next word is taken
      }
    }
    if (scripted && !spec.optionsAfterScript) break;
    if (scriptNext) {
      const valueIndex = index + 1;
      add(shellScript(command, tokens[valueIndex], valueIndex + 1 < tokens.length));
      index = valueIndex;
      scripted = true;
      break;
    }
  }
  return { texts, scripted };
}

function optionsBeforeSeparator(args, valueOptions = []) {
  const values = new Set(valueOptions);
  const options = [];
  for (let index = 0; index < args.length && args[index] !== '--'; index += 1) {
    const option = args[index];
    options.push(option);
    if (values.has(option)) index += 1;
  }
  return options;
}

function hasShortOption(options, target, valueOptions = []) {
  return options.some((option) => {
    if (!/^-[^-]+$/.test(option)) return false;
    for (const flag of option.slice(1)) {
      if (flag === target) return true;
      if (valueOptions.includes(flag)) break;
    }
    return false;
  });
}

function containsForceFlag(options, valueOptions = []) {
  return (
    options.includes('--force') || hasShortOption(options, 'f', valueOptions)
  );
}

// The subcommands whose flags and pathspecs decide the verdict: an undecoded argument of one of them may be such a flag or pathspec.
const DESTRUCTIVE_SUBCOMMANDS = new Set(['reset', 'clean', 'branch', 'checkout', 'restore']);

function destructiveLabel(tokens, inherited = new Map()) {
  const invocation = gitInvocation(tokens, inherited);
  if (!invocation) return null;
  if (invocation.label) return invocation.label;

  const { subcommand, args, xargs } = invocation;
  // Under xargs a word of the input completes these subcommands into the destructive form, so the form is refused whatever the static words are.
  if (xargs && XARGS_LABELS.has(subcommand)) return XARGS_LABELS.get(subcommand);
  if (DESTRUCTIVE_SUBCOMMANDS.has(subcommand) && args.some((arg) => arg.includes(UNDECODED))) return UNDECODED_LABEL;

  if (subcommand === 'push') {
    const options = optionsBeforeSeparator(args, [
      '--repo',
      '--push-option',
      '-o',
      '--receive-pack',
      '--exec',
      '--refmap',
    ]);
    return options.some((option) => option === '--dry-run' || option === '-n')
      ? null
      : LABELS.push;
  }

  if (subcommand === 'reset') {
    const options = optionsBeforeSeparator(args);
    return options.includes('--hard') ? LABELS.hardReset : null;
  }

  if (subcommand === 'clean') {
    const options = optionsBeforeSeparator(args, ['-e', '--exclude']);
    const dryRun =
      options.includes('--dry-run') || hasShortOption(options, 'n', ['e']);
    const force = containsForceFlag(options, ['e']);
    return force && !dryRun ? LABELS.clean : null;
  }

  if (subcommand === 'branch') {
    const options = optionsBeforeSeparator(args, ['--format', '--sort']);
    const deletes = options.some(
      (option) =>
        option === '--delete' ||
        (/^-[^-]+$/.test(option) && /[dD]/.test(option.slice(1))),
    );
    return deletes &&
      (containsForceFlag(options) ||
        options.some(
          (option) => /^-[^-]+$/.test(option) && option.slice(1).includes('D'),
        ))
      ? LABELS.forceDelete
      : null;
  }

  if (subcommand === 'checkout' || subcommand === 'restore') {
    const separator = args.indexOf('--');
    const pathspecArgs = separator === -1 ? args : args.slice(separator + 1);
    const valueOptions =
      subcommand === 'checkout'
        ? new Set([
            '-b',
            '-B',
            '--branch',
            '--orphan',
            '--conflict',
            '--pathspec-from-file',
          ])
        : new Set(['-s', '--source', '--conflict', '--pathspec-from-file']);
    const pathspecs =
      separator === -1
        ? args.filter(
            (arg, index) =>
              !arg.startsWith('-') &&
              !(index > 0 && valueOptions.has(args[index - 1])),
          )
        : pathspecArgs;
    if (pathspecs.includes('.')) {
      return subcommand === 'checkout' ? LABELS.checkout : LABELS.restore;
    }
  }

  return null;
}

// The splitter above stays the first detector. The shared parser (scripts/lib/shell-parse.mjs) is the second one and
// feeds the same destructiveLabel check. A command the splitter misses (a redirection glued to a word, a redirection
// before the command word, an ANSI-C word, a substitution after an apostrophe in an unquoted here-document body, a
// substitution in an arithmetic expansion or an array assignment) is still caught. The two verdicts only add up: a
// command blocked today stays blocked, except a substitution after a $( or a backtick that the splitter cannot close: shellCommands
// takes none from there, and the second detector decides them.
// The directory a destructive command acts on, and the arguments of its subcommand. The result is { label, dir, gitArgs, targetUncertain }:
// dir is the directory git runs in (cwd when nothing moves it), gitArgs the arguments after the subcommand (the removal options of clean), and
// targetUncertain is true when dir may not be the directory git acts on: a nested shell text, a label the guard cannot read, or a directory
// that is an expansion or an empty word. The label is what the guard reports; the directory is what the snapshot of the worktree reads.
function destructiveCommandLabel(command, cwd) {
  const commands = shellCommands(command);
  const topLevel = commands.length;
  // The variables the command assigns: the environment its git commands read their aliases from.
  const assigned = assignedValues(commands);
  // A cd or pushd before the destructive command moves the directory of the commands after it. Parentheses and pipes run a command in a
  // subshell, which this reading does not follow: a cd in such a text makes the directory uncertain.
  const grouped = /[()|]/.test(command);
  let location = { dir: cwd, uncertain: false };
  for (let index = 0; index < commands.length; index += 1) {
    for (const tokens of expandGitAliases(commands[index], assigned)) {
      const nestedCommand = shellCommand(tokens);
      if (nestedCommand !== null) commands.push(...shellCommands(nestedCommand));
      const label = destructiveLabel(tokens, assigned);
      if (label) {
        return index < topLevel
          ? destructiveTarget(label, tokens, location)
          : { label, dir: location.dir, gitArgs: gitTarget(tokens)?.args ?? null, targetUncertain: true };
      }
    }
    if (index < topLevel) location = moveLocation(location, commands[index], grouped);
  }
  const label = parsedDestructiveLabel(command);
  return label ? { label, dir: cwd, gitArgs: null, targetUncertain: true } : null;
}

// A path that is read as written: no expansion, no home, no glob, not empty, and not an option of cd (cd -P, cd -).
const LITERAL_PATH = /^[^-$`~*?[{][^$`~*?[{]*$/;

function gitTarget(tokens) {
  const invocation = gitInvocation(tokens);
  return invocation && invocation.subcommand !== undefined ? invocation : null;
}

function destructiveTarget(label, tokens, location) {
  const command = commandStart(tokens);
  // An omc command has no git -C: it runs in the directory of the shell, which the guard tracks. Only an xargs input can make that uncertain.
  if (command?.executable === 'omc') return { label, dir: location.dir, gitArgs: null, targetUncertain: location.uncertain || command.xargs === true };
  const invocation = gitTarget(tokens);
  if (invocation === null) return { label, dir: location.dir, gitArgs: null, targetUncertain: true };
  let dir = location.dir;
  // Under xargs the input can add words to the command (its arguments, a clean option): the arguments read here may not be the ones that run.
  let uncertain = location.uncertain || invocation.xargs === true;
  for (const value of invocation.chdirs) {
    if (LITERAL_PATH.test(value)) dir = resolve(dir, value);
    else uncertain = true;
  }
  return { label, dir, gitArgs: invocation.args, targetUncertain: uncertain };
}

// The directory after a top-level command: cd and pushd move it to their literal path, and anything else that moves it (popd, a cd
// without a literal path) leaves it unknown.
function moveLocation(location, tokens, grouped) {
  if (tokens[0] === 'cd' || tokens[0] === 'pushd') {
    if (grouped || tokens[1] === undefined || !LITERAL_PATH.test(tokens[1])) return { dir: location.dir, uncertain: true };
    return { dir: resolve(location.dir, tokens[1]), uncertain: location.uncertain };
  }
  if (tokens[0] === 'popd') return { dir: location.dir, uncertain: true };
  return location;
}

// A plain {name} word (no quotes, no escapes): bash reads it as a descriptor variable when a redirection follows it.
function isDescriptorName(token) {
  return (
    token.parts.length === 1 &&
    token.parts[0].kind === 'lit' &&
    /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(token.parts[0].text)
  );
}

// The value of a word as bash reads it: quote removal as wordValue does it, and each $'...' part decoded by ansiValue. A part that
// does not decode gives UNDECODED in its place.
function decodedWordValue(word, source) {
  return word.parts.map((part) => (part.kind === 'ansi' ? (ansiValue(part.text) ?? UNDECODED) : wordValue({ parts: [part] }, source))).join('');
}

// Subcommands in the convention of the shared parser: operators split the list, a word is its value with quotes
// removed, and the substitutions inside a word are listed after the subcommand that holds them. The word after a
// redirection is the target of that redirection, not an argument of the command. A substitution inside it still runs,
// so it is listed. The here-document bodies come last: an unquoted body is expanded like a double-quoted string, so its
// substitutions run, and the body itself is not a command. A quoted body has no parts and is skipped.
function parsedSubcommands(source, tokens, heredocs = []) {
  const subs = [];
  let current = [];
  let pending = [];
  let target = false;
  const nested = (parts) => {
    for (const part of parts) {
      if (part.tokens) {
        // A backtick text is a command text of its own, with the here-documents read inside it.
        const backtick = part.kind === 'backtick';
        const text = backtick ? part.text.replace(/\\([`\\$])/g, '$1') : source;
        pending.push(...parsedSubcommands(text, part.tokens, backtick ? part.heredocs : []));
      }
      if (part.parts) nested(part.parts);
    }
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === 'word') {
      // {name}>file has no command word: the redirection that follows it starts at the end of the word.
      const next = tokens[index + 1];
      const descriptor =
        next?.type === 'redir' &&
        next.start === token.end &&
        isDescriptorName(token);
      if (!target && !descriptor) current.push(decodedWordValue(token, source));
      target = false;
      nested(token.parts);
    } else if (token.type === 'redir') {
      // A here-document delimiter is kept by the lexer in token.target, not as a token of its own.
      target = token.value !== '<<' && token.value !== '<<-';
    } else if (token.type === 'op') {
      if (current.length) subs.push(current);
      subs.push(...pending);
      current = [];
      pending = [];
      target = false;
    }
  }
  if (current.length) subs.push(current);
  subs.push(...pending);
  pending = [];
  for (const doc of heredocs) {
    if (!doc.quoted && doc.parts) nested(doc.parts);
  }
  subs.push(...pending);
  return subs;
}

// Each text is checked once per call and set of inherited assignments. A text that appears twice (a bash -c string nested in a substitution) returns
// null the second time, as it did the first time: a label would have ended the call. Without this, nested bash -c
// strings double the work at every level.
// A text nested deeper than the tokenizer goes (too-deep) is not read to its end, so this guard cannot tell whether a git command
// sits in the part it did not read. It refuses such a text; the label names the reason. An arithmetic end that bash may read two
// ways (ambiguous: an apostrophe is a quote or data there), or that cannot be ended within the scan limit, the budget or the text, is
// refused the same way, and so is an unclosed $[, a $'...' inside ${...}, $((...)) or $[...] that sits in double quotes or in an unquoted here-document body (a $[...] anywhere), whose text holds a dollar, a back quote, a double quote or the character that closes or opens its construct, or whose $' is unclosed (shell-parse.mjs),
// a '<(' or '>(' in an unquoted ${ } (the lexer does not read the substitution there), a backslash-newline that bash joins into $[, $((, $' or $", a backslash-newline between < or > and ( in an extglob or array group, and a backslash-newline
// in the text that bash joins into the end of $(( or (( (inside the expression or between its two closing parentheses). The splitter runs first and
// keeps its own label for a git command it finds before that point. A here-document delimiter that does not decode (an ANSI-C escape this
// lexer does not read), or that has a backslash-newline bash joins into it, is refused the same way, and so is an unquoted here-document whose backslash-newline bash joins into a closing line
// (the two readings end the body on different lines), and a here-document with no closing line: the rest of its text is its body, and a
// command after a closing line this guard cannot find would be hidden there. The /dev guard refuses the same errors with the same labels
// (dev-guard.mjs); the unclosed here-document is denied by the shell checks instead (check heredoc). A redirection operator that a backslash-newline splits is refused with the delimiter label.
const TOO_DEEP_LABEL = 'nest too deep to inspect';
const AMBIGUOUS_LABEL = 'ambiguous arithmetic end to inspect';
const DELIMITER_LABEL = 'ambiguous here-document delimiter to inspect';
const UNTERMINATED_LABEL = 'unterminated here-document to inspect';
// A $'...' word whose escapes do not decode is refused the same way where its value decides the verdict: as a command word, as a word before
// the subcommand of git (an option or the subcommand itself), as an argument of a destructive subcommand (reset, clean, branch, checkout,
// restore), and as the text of a shell (bash -c). A word of any other argument is not read, so a commit message with an escape passes.
const UNDECODED_LABEL = 'ambiguous ANSI-C word to inspect';
// A git command under xargs whose command word or subcommand comes from the input is not known: it is refused.
const XARGS_LABEL = 'command from xargs input to inspect';
// A shell text that the input of xargs or parallel completes (its script, or its positional parameters): not known, refused.
const INPUT_LABEL = 'command from input to inspect';
// A git word in the call of parallel, or a shell text it holds that names git: the command, a value or an option (parallelLabel).
const PARALLEL_LABEL = 'git in parallel arguments to inspect';
const XARGS_LABELS = new Map([
  ['reset', LABELS.hardReset],
  ['clean', LABELS.clean],
  ['branch', LABELS.forceDelete],
  ['checkout', LABELS.checkout],
  ['restore', LABELS.restore],
]);

// True when a here-document at any depth of a text has no closing line: among the here-documents of the text (the ones in the body of
// another here-document included) and, recursively, among those of every backtick text in the text, in the tokens and in the bodies.
function hasUnterminatedHeredoc(tokens, heredocs) {
  if (heredocs.some((h) => !h.terminated)) return true;
  let found = false;
  const visit = (part) => {
    if (!found && part.kind === 'backtick' && hasUnterminatedHeredoc(part.tokens, part.heredocs)) found = true;
  };
  walkBashParts(tokens, visit);
  for (const h of heredocs) if (h.parts) walkParts(h.parts, visit);
  return found;
}

function parsedDestructiveLabel(command, seen = new Set(), inherited = new Map()) {
  // A text is read once for each set of inherited assignments: under other assignments the same text may run another alias.
  const key = JSON.stringify([command, [...inherited]]);
  if (seen.has(key)) return null;
  seen.add(key);
  const parsed = tokenizeBash(command);
  if (parsed.errors.some((e) => e.kind === 'too-deep')) return TOO_DEEP_LABEL;
  const ambiguous = parsed.errors.find((e) => e.kind === 'ambiguous');
  if (ambiguous) return ambiguous.what === '<<' ? DELIMITER_LABEL : AMBIGUOUS_LABEL;
  if (hasUnterminatedHeredoc(parsed.tokens, parsed.heredocs)) return UNTERMINATED_LABEL;
  const subcommands = parsedSubcommands(command, parsed.tokens, parsed.heredocs);
  const assigned = assignedValues(subcommands, inherited);
  for (const subcommand of subcommands) {
    for (const words of expandGitAliases(subcommand, assigned)) {
      const label = destructiveLabel(words, assigned);
      if (label) return label;
      const nestedCommand = shellCommand(words);
      if (nestedCommand !== null) {
        const nestedLabel = textLabel(nestedCommand, seen, assigned);
        if (nestedLabel) return nestedLabel;
      }
    }
  }
  return null;
}

// The snapshot of a destructive command's target. Push changes no tree and is not snapshotted. A branch deletion keeps the tips of the
// branches (branch-tips.json), not the tree. Any other label keeps the tree: the tracked changes, diff.patch, and the untracked files the
// command would remove.
function snapshotTarget(target, directory, cleanLabel) {
  if (target.label === LABELS.forceDelete) {
    const dir = target.targetUncertain ? directory : target.dir;
    const branches = (target.gitArgs ?? []).filter((arg) => arg !== '--' && !arg.startsWith('-'));
    const path = preserveBranchTips(dir, branches);
    const reasons = [];
    if (target.targetUncertain) reasons.push('target-unknown');
    if (path === null) reasons.push('no-repository');
    return { path, stashRef: null, snapshotComplete: reasons.length === 0, incompleteReasons: reasons };
  }
  return preserveDirtyWorktree(target.targetUncertain ? directory : target.dir, {
    maxBytes: preserveMaxBytesFromEnv(process.env.OMC_PRESERVE_MAX_BYTES),
    cleanArgs: cleanLabel && target.gitArgs ? target.gitArgs : undefined,
    targetUncertain: target.targetUncertain,
  });
}

async function main() {
  const guard = process.env.OMC_GIT_GUARDRAILS;
  const preserve = preserveModeFromEnv(process.env.OMC_PRESERVE_DIRTY);
  if (guard === '0' && preserve === 'off') process.exit(0);

  const raw = await readStdin(3000);
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  // Blocking requires both a destructive command and an active guard. The
  // command parse is pure and cheap; the mode lookup reads state and runs git,
  // so only pay for it when the command could actually be blocked (#4221).
  const command = commandFromPayload(payload);
  if (!command) process.exit(0);
  const data = payload && typeof payload === 'object' ? payload : {};
  const directory = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
  const target = destructiveCommandLabel(command, directory);
  if (!target) process.exit(0);
  const { label } = target;

  let activeMode = null;
  if (guard === '1') activeMode = 'explicit';
  else if (guard !== '0') {
    const sessionId = typeof data.session_id === 'string' ? data.session_id : undefined;
    activeMode = await activeUnattendedMode(directory, sessionId);
  }
  // A push is never snapshotted: it publishes history and changes no tree.
  const snapshot = preserve === 'off' || label === LABELS.push ? null : snapshotTarget(target, directory, label === LABELS.clean);
  const incomplete = snapshot !== null && !snapshot.snapshotComplete ? snapshot.incompleteReasons.join(', ') : null;
  if (preserve === 'require' && incomplete !== null) {
    process.stderr.write(
      `Git guardrail: blocked "${label}" because its snapshot of the dirty worktree is incomplete (${incomplete}). Free the space or the time, or run it without OMC_PRESERVE_DIRTY=require.\n`,
    );
    process.exit(2);
  }
  if (activeMode !== null && guard !== '0') {
    const note = snapshot?.path ? `\n${preservedNote(snapshot)}` : '';
    process.stderr.write(`${guardMessage(label, activeMode === 'explicit' ? null : activeMode)}${note}\n`);
    process.exit(2);
  }
  if (snapshot?.path) {
    process.stdout.write(
      `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: preservedNote(snapshot) } })}\n`,
    );
  }
  process.exit(0);
}

function preservedNote(snapshot) {
  const ref = snapshot.stashRef ? ` (stash ref ${snapshot.stashRef})` : '';
  return `Dirty worktree preserved at ${snapshot.path}${ref}.`;
}

await main();
