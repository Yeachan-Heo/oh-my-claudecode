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
 *
 * A guardrail must bite to count: feed it a planted violation and watch it
 * block before trusting it in a session (see refit's landing rule).
 */

import { existsSync, readFileSync } from 'fs';
import { readStdin } from './lib/stdin.mjs';
import { resolveSessionStatePathsForHook } from './lib/state-root.mjs';
import { ansiValue, tokenizeBash, walkBashParts, walkParts, wordValue } from './lib/shell-parse.mjs';

const LABELS = {
  push: 'git push',
  hardReset: 'git reset --hard',
  clean: 'git clean -f',
  forceDelete: 'git branch -D',
  checkout: 'git checkout . (working-tree discard)',
  restore: 'git restore . (working-tree discard)',
};

// The mark of a $'...' part whose escapes do not decode (ansiValue gives null): bash may read any text there, so the value of the word
// is unknown. The checks that need such a word refuse it with UNDECODED_LABEL; a NUL in the source text is refused the same way.
const UNDECODED = '\u0000';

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

  while (index < tokens.length) {
    if (tokens[index].includes(UNDECODED)) return { executable: UNDECODED, index };
    const executable = tokens[index].split(/[\\/]/).pop().toLowerCase();
    if (executable === 'git' || executable === 'git.exe')
      return { executable: 'git', index };

    // A brace group runs its commands, so its first word is the command: `{ git push; }`, `time { git push; }`.
    if (executable === '{') {
      index += 1;
      continue;
    }

    if (executable === 'command') {
      index += 1;
      if (tokens[index] === '-p' || tokens[index] === '--') index += 1;
      continue;
    }

    if (executable === 'exec') {
      index += 1;
      if (tokens[index] === '--') index += 1;
      else if (tokens[index] === '-a') index += 2;
      continue;
    }

    if (executable === 'nohup') {
      index += 1;
      if (tokens[index] === '--') index += 1;
      continue;
    }

    if (executable === 'time') {
      index += 1;
      while (['-p', '-v'].includes(tokens[index])) index += 1;
      if (['-f', '--format', '-o', '--output'].includes(tokens[index]))
        index += 2;
      continue;
    }

    if (executable === 'sudo') {
      index += 1;
      while (index < tokens.length && tokens[index].startsWith('-')) {
        const option = tokens[index];
        if (option.includes(UNDECODED)) return { executable: UNDECODED, index };
        if (option === '--') {
          index += 1;
          break;
        }
        if (
          [
            '-u',
            '--user',
            '-g',
            '--group',
            '-h',
            '--host',
            '-p',
            '--prompt',
            '-C',
            '--close-from',
            '-T',
            '--command-timeout',
            '-R',
            '--chroot',
            '-D',
            '--chdir',
            '-r',
            '--role',
            '-t',
            '--type',
          ].includes(option)
        ) {
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }

    if (executable === 'env') {
      index += 1;
      while (index < tokens.length && tokens[index].startsWith('-')) {
        const option = tokens[index];
        if (option.includes(UNDECODED)) return { executable: UNDECODED, index };
        if (option === '--') {
          index += 1;
          break;
        }
        if (
          ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'].includes(
            option,
          )
        ) {
          index += 2;
        } else {
          index += 1;
        }
      }
      while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? '')) index += 1;
      continue;
    }

    return { executable, index };
  }

  return null;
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

function gitInvocation(tokens) {
  const command = commandStart(tokens);
  if (!command) return null;
  if (command.executable === UNDECODED) return { undecoded: true };
  if (command.executable !== 'git') return null;
  let index = command.index + 1;

  while (index < tokens.length && tokens[index].startsWith('-')) {
    if (tokens[index].includes(UNDECODED)) return { undecoded: true };
    if (GIT_GLOBAL_VALUE_OPTIONS.has(tokens[index])) {
      if (index + 1 >= tokens.length) return null;
      index += 2;
    } else {
      index += 1;
    }
  }

  if (index >= tokens.length) return null;
  if (tokens[index].includes(UNDECODED)) return { undecoded: true };
  return { subcommand: tokens[index], args: tokens.slice(index + 1) };
}

function shellCommand(tokens) {
  const command = commandStart(tokens);
  if (
    !command ||
    !['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh'].includes(command.executable)
  ) {
    return null;
  }

  for (let index = command.index + 1; index < tokens.length; index += 1) {
    const option = tokens[index];
    if (option.includes(UNDECODED)) return UNDECODED; // this word may be -c, or the script: the text that runs is not known
    if (option === '--') continue;
    if (option === '-c') return tokens[index + 1] ?? null;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(option)) return tokens[index + 1] ?? null;
    if (!option.startsWith('-')) return null;
  }

  return null;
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

function destructiveLabel(tokens) {
  const invocation = gitInvocation(tokens);
  if (!invocation) return null;
  if (invocation.undecoded) return UNDECODED_LABEL;

  const { subcommand, args } = invocation;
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
function destructiveCommandLabel(command) {
  const commands = shellCommands(command);
  for (let index = 0; index < commands.length; index += 1) {
    const tokens = commands[index];
    const nestedCommand = shellCommand(tokens);
    if (nestedCommand !== null) commands.push(...shellCommands(nestedCommand));
    const label = destructiveLabel(tokens);
    if (label) return label;
  }
  return parsedDestructiveLabel(command);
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

// Each text is checked once per call. A text that appears twice (a bash -c string nested in a substitution) returns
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

function parsedDestructiveLabel(command, seen = new Set()) {
  if (seen.has(command)) return null;
  seen.add(command);
  const parsed = tokenizeBash(command);
  if (parsed.errors.some((e) => e.kind === 'too-deep')) return TOO_DEEP_LABEL;
  const ambiguous = parsed.errors.find((e) => e.kind === 'ambiguous');
  if (ambiguous) return ambiguous.what === '<<' ? DELIMITER_LABEL : AMBIGUOUS_LABEL;
  if (hasUnterminatedHeredoc(parsed.tokens, parsed.heredocs)) return UNTERMINATED_LABEL;
  for (const words of parsedSubcommands(command, parsed.tokens, parsed.heredocs)) {
    const label = destructiveLabel(words);
    if (label) return label;
    const nestedCommand = shellCommand(words);
    if (nestedCommand !== null) {
      // A shell text with an undecoded word cannot be read again: the words it holds are not known.
      if (nestedCommand.includes(UNDECODED)) return UNDECODED_LABEL;
      const nestedLabel = parsedDestructiveLabel(nestedCommand, seen);
      if (nestedLabel) return nestedLabel;
    }
  }
  return null;
}

async function main() {
  if (process.env.OMC_GIT_GUARDRAILS === '0') process.exit(0);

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
  const label = destructiveCommandLabel(command);
  if (!label) process.exit(0);

  const explicit = process.env.OMC_GIT_GUARDRAILS === '1';
  let activeMode = null;
  if (!explicit) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const directory =
      typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
    const sessionId =
      typeof data.session_id === 'string' ? data.session_id : undefined;
    activeMode = await activeUnattendedMode(directory, sessionId);
    if (!activeMode) process.exit(0);
  }

  process.stderr.write(`${guardMessage(label, activeMode)}\n`);
  process.exit(2);
}

await main();
