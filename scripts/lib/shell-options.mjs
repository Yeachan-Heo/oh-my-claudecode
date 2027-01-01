// Shell command option parsing shared by the git guard and the session guard: which -c/--command text a shell runs, which options
// take values, and how GNU env -S splits its text. The shells in SHELL_NAMES and their option tables are read the same way by both guards.

import { longOption } from './shell-wrappers.mjs';

// The mark of a $'...' part whose escapes do not decode (ansiValue gives null): bash may read any text there, so the value of the word
// is unknown. A guard that needs such a word refuses it.
export const UNDECODED = '\u0000';
// A shell text that the input of xargs or parallel completes: the words of the text are not known, so it is refused.
export const INPUT_TEXT = '\u0001';
export const commandName = (word) => word.split(/[\\/]/).pop().toLowerCase();
export const executableName = (word) => commandName(word).replace(/\.exe$/, '');
// Git global options that take their value as the next word.
export const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--attr-source',
  '--shallow-file',
]);
export const SHELL_NAMES = new Set(['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh', 'mksh', 'rbash', 'yash', 'fish', 'csh', 'tcsh']);
// A positional parameter ($0, $1, $@, $*, ${1}, ${@}...): its value is a word after the shell text, or the input of xargs.
export const POSITIONAL = /\$(?:[0-9@*]|\{[0-9@*])/;

// GNU env -S reads \_ outside quotes as an argument separator; other escapes stay as written.
export const envSplitText = (text) => text.replace(/\\(.)/gs, (pair, c) => (c === '_' ? ' ' : pair));
const ENV_ESCAPES = { f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
// The argv words GNU env -S builds from its split string: quoting and the documented escapes (unquoted or in double quotes),
// \_ as an argument separator outside quotes, \c stopping the scan. Returns null when the text needs expansion or an escape
// the guard cannot read, so the caller asks.
export function envSplitWords(text) {
  const words = [];
  let current = '';
  let inWord = false;
  let quote = null;
  const pushWord = () => {
    if (inWord) {
      words.push(current);
      current = '';
      inWord = false;
    }
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote === "'") {
      if (char === "'") {
        quote = null;
      } else if (char === '\\' && index + 1 < text.length && (text[index + 1] === '\\' || text[index + 1] === "'")) {
        current += text[index + 1];
        index += 1;
        inWord = true;
      } else {
        current += char;
        inWord = true;
      }
      continue;
    }
    if (char === '\\') {
      if (index + 1 >= text.length) return null;
      const next = text[index + 1];
      index += 1;
      if (next === '_') {
        if (quote === '"') {
          current += ' ';
          inWord = true;
        } else {
          pushWord();
        }
        continue;
      }
      if (next === 'c') {
        pushWord();
        return words;
      }
      const decoded = ENV_ESCAPES[next] ?? (next === "'" || next === '"' || next === '\\' || next === '#' || next === '$' ? next : null);
      if (decoded === null) return null;
      current += decoded;
      inWord = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
        inWord = true;
      } else if (char === '$') {
        return null;
      } else {
        current += char;
        inWord = true;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
      continue;
    }
    if (char === '$') return null;
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\v' || char === '\f') {
      pushWord();
      continue;
    }
    if (char === '#' && !inWord) return words;
    current += char;
    inWord = true;
  }
  if (quote !== null) return null;
  pushWord();
  return words;
}
export const shellWord = (word) => `'${word.replace(/'/g, "'\\''")}'`;
// The index in args (the words after trap) of the text that trap runs when a signal arrives, or -1 when it sets none: trap -l, -p and -P print, and a
// single operand is a signal to reset.
export function trapActionIndex(args) {
  let index = 0;
  while (index < args.length && /^-./.test(args[index]) && args[index] !== '--') {
    if (/^-[lpP]/.test(args[index])) return -1;
    index += 1;
  }
  if (args[index] === '--') index += 1;
  return index + 1 < args.length ? index : -1;
}
export const isReplaced = (word, replace) => word.includes('{') || (replace !== undefined && word.includes(replace));
// A plain {name} word (no quotes, no escapes): bash reads it as a descriptor variable when a redirection follows it.
export const isDescriptorName = (token) =>
  token.parts.length === 1 &&
  token.parts[0].kind === 'lit' &&
  /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(token.parts[0].text);
// The words a shell expands before the command runs: a variable, a substitution, a glob, a tilde, a brace list. A replacement string such
// as {} or {1} is not a brace list.
export const EXPANDED_COMMAND = /^~|[$`*?[]|\{[^{}]*(,|\.\.)[^{}]*\}/;

// The replace string of xargs for the option word a: -I STR (the rest of the word, or the next word: next), -i[STR] and --replace[=STR] (STR is {} when
// none is given). An unambiguous prefix of --replace (--rep=@) is that option too, as getopt_long reads it. Undefined when a is not one of them.
export function replaceOption(spec, a, next) {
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

// A word that a shell expands at its start: its value may be an option. A word expanded later (scripts/*.sh) names a path that starts as written.
const EXPANDED_OPTION = /^[$`*?[{]/;
const EXPANSION_SYNTAX = /[$`(){}*?[\]]/;
// Whether an expanded word names a path: it has a slash, and no expansion syntax follows its last slash ("$DIR/run.sh", "${DIR}/run.sh",
// "$(dirname "$0")/run.sh"). A shell option holds no slash, so such a word is a path or an invalid option the shell stops at. One scan, no nested quantifier.
function namesPath(word) {
  const slash = word.lastIndexOf('/');
  return slash !== -1 && !EXPANSION_SYNTAX.test(word.slice(slash + 1));
}

// The options of the shells the guard reads (readShellOptions). script: the letter whose value is the shell text (-c). init: the letter whose value fish
// runs before its script (fish -C), or null. textRest: the rest of a script or init word is its text too (fish -cTEXT, -CTEXT). value: the letters that take
// a value: the rest of their word, or the next word when the rest is empty. valueRest: the letters whose value is only the rest of their word (csh -DFOO,
// never the next word). readings: how a value letter is read. true: it takes the next word even when more letters follow in its word (bash, dash, sh and rbash:
// -oc pipefail takes pipefail, and c is still read). false: it takes the rest of its word, as getopt does. The shells whose -o form is not checked on a live shell (ash, ksh,
// mksh, zsh, yash) are read both ways. scriptLong and initLong: the long options whose value is shell text; valueLong: the long options whose value is not text. --command is
// read as the script in every shell, bash does not take it: the conservative reading. optionsAfterScript: the options go on after the script (fish
// reads every -c and -C up to the first word that is not an option); the POSIX shells stop at the script. None of these lists is checked on a live shell.
export const POSIX_SHELL_OPTIONS = {
  script: 'c', init: null, textRest: false, value: 'oO', valueRest: '', readings: [true], optionsAfterScript: false,
  scriptLong: ['--command'], initLong: [], valueLong: ['--rcfile', '--init-file'],
};
// bash, sh and rbash (bash in restricted mode): -rcfile and -init-file take the next word as their value, but only before the first short option
// (bash -rcfile FILE -c TEXT). After one, the same word is a cluster of letters (bash -x -rcfile FILE).
export const BASH_SHELL_OPTIONS = { ...POSIX_SHELL_OPTIONS, valueLong: [...POSIX_SHELL_OPTIONS.valueLong, '-rcfile', '-init-file'] };
export const BOTH_FORMS_SHELL_OPTIONS = { ...POSIX_SHELL_OPTIONS, readings: [true, false] };
// csh and tcsh: -o and -O are no value letters; -D takes the rest of its word (tcsh -DFOO -c TEXT), and no next word.
export const CSH_SHELL_OPTIONS = { ...POSIX_SHELL_OPTIONS, value: '', valueRest: 'D', readings: [false], valueLong: [] };
// fish: -d, -D, -o, -p and -f take a value that is not text (-d, -o, -p, -f are on the manual page; -D and --debug-stack-frames are not, and are read as
// value options: the conservative reading). fish also parses its options after -c: it reads every -c and -C text up to the first word that is not an option.
export const FISH_SHELL_OPTIONS = {
  script: 'c', init: 'C', textRest: true, value: 'dDfop', valueRest: '', readings: [false], optionsAfterScript: true,
  scriptLong: ['--command'], initLong: ['--init-command'],
  valueLong: ['--debug', '--debug-output', '--debug-stack-frames', '--features', '--profile', '--profile-startup'],
};
export const SHELL_OPTIONS = new Map([
  ['bash', BASH_SHELL_OPTIONS], ['sh', BASH_SHELL_OPTIONS], ['rbash', BASH_SHELL_OPTIONS],
  ['ash', BOTH_FORMS_SHELL_OPTIONS], ['ksh', BOTH_FORMS_SHELL_OPTIONS], ['mksh', BOTH_FORMS_SHELL_OPTIONS], ['zsh', BOTH_FORMS_SHELL_OPTIONS],
  ['yash', BOTH_FORMS_SHELL_OPTIONS], ['csh', CSH_SHELL_OPTIONS], ['tcsh', CSH_SHELL_OPTIONS], ['fish', FISH_SHELL_OPTIONS],
]);

// The script of a shell's -c (the word after the option), or the text of its --command=TEXT: INPUT_TEXT when the input decides it. Under xargs, a
// script that uses the positional parameters or the replace string, or a script that is missing (the input is the script); otherwise, a script that
// uses the positional parameters while words follow it (followed: their values are those words). What runs is not known then, so it is refused.
// The descriptor named by a script path: /dev/stdin is 0, and /dev/fd/N and /proc/self/fd/N name descriptor N. Null for any other path.
function descriptorNumber(path) {
  if (path === '/dev/stdin') return '0';
  const match = /^\/(?:dev\/fd|proc\/self\/fd)\/(\d+)$/.exec(path);
  return match ? match[1] : null;
}
function shellScript(command, script, followed) {
  if (script === undefined) return command.xargs ? INPUT_TEXT : null;
  const fromInput = command.xargs
    ? POSITIONAL.test(script) || (command.replace !== undefined && script.includes(command.replace))
    : POSITIONAL.test(script) && followed;
  return fromInput ? INPUT_TEXT : script;
}

// Reads the options of a shell command from the words after its name: the script (the value of -c or --command), the text fish runs first (the value
// of -C or --init-command), and the values of the options that are skipped. nextValue: a value letter takes the next word even when more letters follow
// in its word (-oc pipefail); otherwise it takes the rest of its word, or the next word when the rest is empty. Returns the texts it found and whether a script decided them.
export function readShellOptions(command, tokens, spec, nextValue, budget = { remaining: Infinity, texts: Infinity }) {
  const texts = [];
  let scripted = false; // the script has decided the text, or an undecoded word may stand for it
  let afterScript = false; // the words are the options after a -c, so the first word that is no option is the script (bash -c -- 'git push')
  let operand = false; // a non-option word is a script file, unless -s forces the commands to be read from stdin
  let stdinOption = false; // -s: read the commands from stdin even when operands follow
  let stdinOperand = false; // an explicit /dev/stdin or /dev/fd/0 script operand reads stdin
  let descriptor = null; // a /dev/fd/N or /proc/self/fd/N script operand: N, whose content is supplied by a redirection of the command
  let shortSeen = false; // a short option cluster was read: a single-dash long option after it is not an option of the shell
  const charge = (length) => {
    if (budget.remaining < 0) return false;
    if (length > budget.remaining || budget.texts <= 0) {
      budget.remaining = -1;
      return false;
    }
    budget.remaining -= length;
    budget.texts -= 1;
    return true;
  };
  const addScript = (raw, followed) => {
    if (raw === undefined) {
      const text = shellScript(command, undefined, followed);
      if (text !== null && charge(0)) texts.push(text);
      return;
    }
    // Charge the raw suffix before shellScript() scans it for positional parameters.
    if (!charge(raw.length)) return;
    const text = shellScript(command, raw, followed);
    if (text !== null) texts.push(text);
  };
  for (let index = command.index + 1; index < tokens.length; index += 1) {
    if (budget.remaining < 0) break;
    const option = tokens[index];
    if (option.includes(UNDECODED)) {
      texts.push(UNDECODED); // this word may be -c, or the script: the text that runs is not known
      scripted = true;
      break;
    }
    if (option === '--' || option === '-') {
      // -- (or a bare - in bash) ends the options: after a -c the next word is the script (bash -c -- --login), even when it starts with - or +, and
      // a -c after it is its positional parameter. Before a -c the next word is the script file, which runs no text.
      if (afterScript && index + 1 < tokens.length) {
        addScript(tokens[index + 1], index + 2 < tokens.length);
        scripted = true;
      } else if (!afterScript && index + 1 < tokens.length) {
        const fd = descriptorNumber(tokens[index + 1]);
        if (fd === '0') {
          stdinOperand = true;
        } else {
          if (fd !== null) descriptor = fd;
          operand = true;
        }
      }
      break;
    }
    if (!shortSeen && option[0] === '-' && option.length > 2 && !option.startsWith('--') && spec.valueLong.includes(option)) {
      // A single-dash long option (bash -rcfile FILE -c TEXT) takes the next word as its value, not the letters of a cluster, and only before
      // the first short option: after one (bash -x -rcfile FILE) the same word is a cluster.
      if (tokens[index + 1]?.includes(UNDECODED)) {
        texts.push(UNDECODED);
        scripted = true;
        break;
      }
      index += 1;
      continue;
    }
    if (option.startsWith('--')) {
      // A long option takes its value after = or in the next word. The text of the script ends the options; the words after it are its positional
      // parameters. The text of an init option (fish --init-command) is read, and the options go on.
      const eq = option.indexOf('=');
      const name = eq === -1 ? option : option.slice(0, eq);
      const isScript = longOption(spec.scriptLong, name) !== undefined;
      if (isScript || longOption(spec.initLong, name) !== undefined) {
        const attached = eq === -1 ? undefined : option.slice(eq + 1);
        const valueIndex = attached === undefined ? index + 1 : index;
        addScript(attached ?? tokens[valueIndex], valueIndex + 1 < tokens.length);
        if (attached === undefined) index += 1;
        if (isScript) {
          scripted = true;
          if (!spec.optionsAfterScript) break;
        }
      } else if (eq === -1 && longOption(spec.valueLong, name) !== undefined) {
        const valueIndex = index + 1;
        if (tokens[valueIndex]?.includes(UNDECODED)) {
          texts.push(UNDECODED);
          scripted = true;
          break;
        }
        index += 1; // the value is the next word: bash --rcfile FILE -c TEXT
      }
      continue;
    }
    if (option[0] !== '-' && option[0] !== '+') {
      // A word that is no option: the script file, or an argument of it; after a -c it is the script. A word that the shell expands at its start may
      // hold an option (bash $X -c TEXT runs TEXT when $X is -e), so it is read as a possible option and the options go on after it, unless it names
      // a path (bash "$DIR/run.sh" -c TEXT runs the file, and its arguments are not options).
      if (afterScript) {
        addScript(option, index + 1 < tokens.length);
        scripted = true;
      } else if (EXPANDED_OPTION.test(option) && !namesPath(option)) {
        operand = true;
        continue;
      } else {
        const fd = descriptorNumber(option);
        if (fd === '0') {
          stdinOperand = true;
        } else {
          if (fd !== null) descriptor = fd;
          operand = true;
        }
      }
      break;
    }
    // A short option cluster. The script letter takes the rest of its word as text too where the shell does (fish), otherwise the next word is the
    // script (bash -lc TEXT); a value letter follows nextValue.
    shortSeen = true;
    let scriptNext = false; // the script is the next word after the values of this cluster
    let ended = false; // a letter took the rest of the cluster as its value
    const letters = option.slice(1);
    for (let k = 0; k < letters.length && !ended; k += 1) {
      if (budget.remaining < 0) {
        ended = true;
        break;
      }
      const letter = letters[k];
      const rest = letters.slice(k + 1);
      if (letter === 's' && spec.script !== 's' && spec.init !== 's' && !spec.value.includes('s') && !spec.valueRest.includes('s')) {
        stdinOption = true;
      }
      if (letter === spec.init || (spec.textRest && letter === spec.script)) {
        // fish -C TEXT runs TEXT before its script; fish -cTEXT is the script in the rest of its word.
        const valueIndex = rest === '' ? index + 1 : index;
        addScript(rest === '' ? tokens[valueIndex] : rest, valueIndex + 1 < tokens.length);
        if (rest === '') index += 1;
        if (letter === spec.script) scripted = true;
        ended = true;
      } else if (letter === spec.script) {
        // The rest of a -c word is read as text too (conservative: dash rejects -c'...'), and the script is the next word.
        if (rest !== '') addScript(rest, true);
        scriptNext = true;
      } else if (spec.value.includes(letter)) {
        if (nextValue) {
          if (tokens[index + 1]?.includes(UNDECODED)) {
            texts.push(UNDECODED);
            scripted = true;
            ended = true;
            break;
          }
          index += 1; // -oc pipefail: pipefail is the value, and the letters after o are still read
        } else {
          if (rest === '') {
            if (tokens[index + 1]?.includes(UNDECODED)) {
              texts.push(UNDECODED);
              scripted = true;
              ended = true;
              break;
            }
            index += 1;
          }
          ended = true;
        }
      } else if (spec.valueRest.includes(letter)) {
        ended = true; // csh -DFOO: the rest of the word is the value, and no next word is taken
      }
    }
    if (scripted && !spec.optionsAfterScript) break;
    if (scriptNext) {
      const valueIndex = index + 1;
      // A POSIX shell reads options after -c too, and `--` ends them: `bash -c -- 'git push -f'`, `bash -c -e 'git push -f'`. The script is the first
      // word after them that is no option, so read the tail as options in this loop (an iterative scan: a long tail of -c words must not recurse).
      if (!spec.optionsAfterScript && valueIndex < tokens.length && (tokens[valueIndex][0] === '-' || tokens[valueIndex][0] === '+')) {
        afterScript = true;
        index = valueIndex - 1;
        continue;
      }
      addScript(tokens[valueIndex], valueIndex + 1 < tokens.length);
      index = valueIndex;
      scripted = true;
      break;
    }
  }
  const readsStdin = !scripted && (stdinOption || stdinOperand || (!operand && !afterScript));
  return { texts, scripted, readsStdin, descriptor };
}
