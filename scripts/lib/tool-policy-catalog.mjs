// Tool policy catalog: the named policies that decide one tool call. A Bash policy reads the simple commands of the command text
// (the wrappers and the assignments in front of a command skipped, a bash -c text read in turn, the substitutions read too);
// a write policy reads the path of the call. A policy returns { decision, reason }, the decision being allow, ask, deny or
// instruct. Which policies run, with which parameters, and in which mode is read by tool-policy.mjs.
//
// Names and descriptions follow failproofai docs-old/built-in-policies.mdx (MIT). The careful-mode rules (the rm exceptions,
// the SQL words, kubectl delete) follow the idea of claude-octopus .cursor-plugin/commands/octo-careful.md (MIT); the text here is
// written for this repository. The git commands (push --force, reset --hard, clean -f) are not here: scripts/git-guardrails.mjs has them.

import { existsSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { WRITE_PATH_FIELDS, walkKernelPath } from './kernel-path.mjs';
import { RESERVED_BEFORE_COMMAND, tokenizeBash, walkBashParts, wordValue } from './shell-parse.mjs';
import { DEV_WRAPPERS } from './shell-wrappers.mjs';

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh']);
const INTERPRETERS = new Set(['python', 'python3', 'perl', 'ruby', 'node']);
const FETCHERS = new Set(['curl', 'wget', 'fetch']);
// The globs that can match an env file: the name starts with .env, or a * { or , stands before it (*.env, {.env,.env.local}); .envrc is not one.
// After .env comes a glob character or a separator; a name that ends in .example (.env.local.example) is not an env file.
const ENV_GLOB = /(?:^|[\/*{,])\.env(?![^,{}\/]*\.example(?:$|[,}]))(?=$|[.*,}{?[])/;
const SHELL_COMMAND_OPTION = /^-[a-zA-Z]*c[a-zA-Z]*$/;
const SQL_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3']);
const SQL_DESTRUCTIVE = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE)\b|\bDELETE\s+FROM\b(?![\s\S]*\bWHERE\b)/i;
const CLOUD_CLIS = new Set(['aws', 'gcloud', 'az']);
const CLOUD_DELETE_WORDS = new Set(['delete', 'rm', 'terminate-instances']);
const RUNNERS = new Set([...SHELLS, ...INTERPRETERS, 'eval', 'source', '.']);
// What runs whatever text it reads from a pipe, whatever came before it.
const SHELL_LIKE = new Set([...SHELLS, 'eval', 'source', '.']);
// A download program named anywhere in the command text: after a separator, a quote, a bracket or a substitution.
// The one pipe that passes: the whole call is cat <plain path> | <interpreter>. The file is read by the interpreter, not run.
const CAT_TO_INTERPRETER = /^[ \t]*cat[ \t]+[A-Za-z0-9._\/][A-Za-z0-9._\/-]*[ \t]*\|[ \t]*(?:python3?|perl|ruby|node)[ \t\r\n]*$/;
const MAX_NESTED = 4;
// A secret flag or assignment and its value. A quoted value is taken whole (a password with spaces, an unclosed quote to the end of the
// text); an unquoted value ends at a space or a shell operator, so `cat /etc/passwd | sh` keeps its pipe.
const SECRET_ASSIGNMENT =
  /((?:token|secret(?:[_-](?:access[_-])?key)?|password|passwd|api[_-]?key|authorization|bearer|(?:private|access)[_-]?key)[=:\s]+)(?:"[^"]*"?|'[^']*'?|[^\s|;&<>]+)/gi;
// The password of `docker login -p`, read only after `docker login`.
const DOCKER_LOGIN_PASSWORD = /(\bdocker\s+login\b[^\n|;&]*?\s-p\s*)(?:"[^"]*"?|'[^']*'?|[^\s|;&<>]+)/g;
const SECRET_TOKEN = /\b(?:sk|ghp|gho|xox[abpr])[-_][A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}/g;

// The directories directly under the working directory that a recursive rm may remove (the default of block-rm-rf).
export const RM_EXEMPT = ['node_modules', 'dist', 'build', '.next', '__pycache__', 'coverage', '.turbo'];

// The guards that one switch enables together (tool-policy setGuardSet). block-rm-rf is not in it: it also refuses ordinary build directories.
export const GUARD_SET = Object.freeze([
  'block-curl-pipe-sh',
  'infra-terraform-destroy',
  'infra-kubectl-delete',
  'infra-cloud-delete',
  'protect-env-files',
]);

// The text a log row keeps: the argv or the path with the values of secrets replaced.
export function maskArgv(text) {
  return String(text).replace(SECRET_ASSIGNMENT, '$1***').replace(DOCKER_LOGIN_PASSWORD, '$1***').replace(SECRET_TOKEN, '***');
}

const hasExpansion = (parts) =>
  parts.some(
    (part) =>
      part.kind === 'param' ||
      part.kind === 'cmdsub' ||
      part.kind === 'backtick' ||
      part.kind === 'procsub' ||
      (part.kind === 'double' && hasExpansion(part.parts)),
  );

// The here-document bodies of a token list, by the offset of the operator that opens each one (redirStart).
const bodiesOf = (heredocs = []) => new Map(heredocs.filter((doc) => doc.redirStart !== undefined).map((doc) => [doc.redirStart, doc.body]));

// The substitutions of a word ($(...), `...`, <(...), and those in its quotes and expansions). A substitution inside another one is
// not listed here: the commands of the outer one are collected from its tokens, and they check their own words.
function substitutionsOf(parts, found = []) {
  for (const part of parts) {
    if (part.tokens !== undefined) found.push(part);
    if (part.parts !== undefined) substitutionsOf(part.parts, found);
  }
  return found;
}

// True when a command downloads: a download command, a word or input that holds a substitution which downloads.
const flagsFetch = (command) => FETCHERS.has(commandOf(command.words).name) || [...command.words, ...command.inputs].some((word) => word.subFetch);

// True when a command downloads (see flagsFetch), or the shell text it runs does (bash -c, eval, a here-document fed to a shell).
function commandFetches(command, scope) {
  if (flagsFetch(command)) return true;
  // Past MAX_NESTED the texts are not read here; readBash marks them unreadable where they sit.
  if (scope.depth >= MAX_NESTED) return false;
  return nestedTexts(command).some((text) => {
    const pipelines = [];
    readBash(text, pipelines, { ...scope, depth: scope.depth + 1 });
    return pipelines.some((pipeline) => pipeline.some(flagsFetch));
  });
}

// True when a substitution in a word ($(...), `...` or <(...)) runs a download command, at any depth. Its tokens were read by the parser
// already, so they are collected as they are, with the here-document bodies of the text they sit in.
function substitutionFetches(parts, source, bodies, scope) {
  return substitutionsOf(parts).some((part) => {
    const isBacktick = part.kind === 'backtick';
    const found = [];
    collect(part.tokens, isBacktick ? part.text.replace(/\\([`\\$])/g, '$1') : source, isBacktick ? bodiesOf(part.heredocs) : bodies, found, scope);
    return found.some((pipeline) => pipeline.some((command) => commandFetches(command, scope)));
  });
}

// The simple commands of one token list, split at the operators; a pipe puts the next command into the same pipeline.
// A command is { words, targets, inputs, stdin }. A word is { value, dynamic, raw, subFetch }: value is the word's text, dynamic is true
// when it holds an expansion, subFetch is true when a substitution in it runs a download. targets are the values of the files of the
// output redirections. inputs are the words of the < and <<< redirections, each with its op. stdin is the text the command reads from its
// standard input: its own here-document or here-string, else the text that the command before it in the pipeline reads (null when none).
function collect(tokens, source, bodies, pipelines, scope) {
  let pipeline = [];
  let words = [];
  let targets = [];
  let inputs = [];
  let heredoc = null;
  let pendingTarget = null;
  let afterPipe = false;
  const endCommand = () => {
    const herestring = inputs.filter((input) => input.op === '<<<').pop();
    if (words.length > 0 || targets.length > 0 || inputs.length > 0 || heredoc !== null) {
      pipeline.push({ words, targets, inputs, stdin: heredoc ?? herestring?.value ?? null });
    }
    words = [];
    targets = [];
    inputs = [];
    heredoc = null;
  };
  const endPipeline = () => {
    endCommand();
    if (pipeline.length > 0) {
      let carried = null;
      for (const command of pipeline) {
        command.stdin ??= carried;
        carried = command.stdin;
      }
      pipelines.push(pipeline);
    }
    pipeline = [];
  };
  for (const token of tokens) {
    if (token.type === 'word') {
      afterPipe = false;
      const value = wordValue(token, source) ?? null;
      const word = {
        value,
        dynamic: hasExpansion(token.parts),
        raw: source.slice(token.start, token.end),
        subFetch: substitutionFetches(token.parts, source, bodies, scope),
      };
      // The word after a redirection without a target of its own is the file that redirection names: a target, not an argument.
      if (pendingTarget === null) words.push(word);
      else if (pendingTarget === '<' || pendingTarget === '<<<') inputs.push({ op: pendingTarget, ...word });
      else targets.push(value);
      pendingTarget = null;
    } else if (token.type === 'redir') {
      // The delimiter of a here-document is its target word; the body it opens is read from the bodies of this token list.
      if (token.target !== undefined) heredoc = bodies.get(token.start) ?? '';
      pendingTarget = token.target === undefined ? token.value : null;
    } else if (token.type === 'op') {
      // A newline or a parenthesis right after a pipe still belongs to the next command of that pipeline.
      if (afterPipe && (token.value === '\n' || token.value === '(')) continue;
      afterPipe = token.value === '|' || token.value === '|&';
      if (afterPipe) endCommand();
      else endPipeline();
    }
  }
  endPipeline();
}

// The command words of a simple command: the names it runs through (wrappers, then the command itself), the word of that
// command, and the argument words and their values after it. Assignments in front are skipped; a null name is a word the tokenizer cannot decode.
function commandOf(words) {
  const names = [];
  let index = 0;
  while (index < words.length) {
    const value = words[index].value;
    if (value === null) {
      names.push(null);
      break;
    }
    if (RESERVED_BEFORE_COMMAND.has(value) && !Object.hasOwn(DEV_WRAPPERS, value)) {
      index += 1;
      continue;
    }
    if (ASSIGNMENT.test(value)) {
      index += 1;
      continue;
    }
    const name = value.split('/').pop();
    names.push(name);
    if (!Object.hasOwn(DEV_WRAPPERS, name)) break;
    const wrapper = DEV_WRAPPERS[name];
    index += 1;
    while (index < words.length && typeof words[index].value === 'string' && words[index].value.startsWith('-')) {
      const option = words[index].value;
      index += 1;
      if (option.startsWith('--')) {
        if (wrapper.val.includes(option)) index += 1;
        continue;
      }
      // A short cluster ends at its first letter that takes a value: the rest of the word is that value, or else the next word (-iu deploy, -uroot).
      for (let at = 1; at < option.length; at += 1) {
        if (wrapper.opt?.includes(option[at])) break;
        if (wrapper.val.includes(`-${option[at]}`)) {
          if (at === option.length - 1) index += 1;
          break;
        }
      }
    }
    index += wrapper.skip ?? 0;
  }
  const word = words[index];
  const argWords = words.slice(index + 1);
  return {
    names,
    word,
    name: word === undefined || names.length === 0 ? null : names[names.length - 1],
    argWords,
    args: argWords.map((item) => item.value),
  };
}

// The double-dash long options of a shell that take a value as the next word: that value is not the script the shell runs.
const SHELL_OPTIONS_WITH_VALUE = new Set(['--rcfile', '--init-file']);
// The single-dash long options of bash and sh: each is one word. Bash reads them only before its first short option; -rcfile and -init-file
// take the next word as their value. After a short option, or in any other shell, the same word is a cluster of letters.
// -debug and -debugger are the --debug and --debugger of bash --help (GNU bash 5.2.37); bash accepts both with one dash, and -debugx is refused.
const BASH_LONG_OPTIONS = new Set(['-debug', '-debugger', '-login', '-noediting', '-noprofile', '-norc', '-posix', '-restricted', '-verbose', '-version']);
const BASH_LONG_VALUE_OPTIONS = new Set(['-init-file', '-rcfile']);
const BASH_LONG_OPTION_SHELLS = new Set(['bash', 'sh']);
// The number of words a single-dash long option of bash or sh takes: 2 for -rcfile FILE, 1 for -norc, 0 when the word is not one of them here.
function bashLongOptionWidth(word, name, shortSeen) {
  if (shortSeen || !BASH_LONG_OPTION_SHELLS.has(name)) return 0;
  if (BASH_LONG_VALUE_OPTIONS.has(word)) return 2;
  return BASH_LONG_OPTIONS.has(word) ? 1 : 0;
}
// The words that name the standard input as the script: a lone -, /dev/stdin, /proc/self/fd/0 and /dev/fd/0.
const STDIN_SCRIPTS = new Set(['-', '/dev/stdin', '/proc/self/fd/0', '/dev/fd/0']);
// A word the reader cannot read (an expansion, a substitution, an undecodable word) may be an option, the standard input or no word at all.
// It is taken as the standard input, so the here-document is read: the safe reading.
// The exception is a path to a script that holds a variable ("$DIR/x.sh", "${ROOT}/run"): a word with a / or a .sh end, and no
// substitution or expansion beyond a plain ${NAME}, names a script.
const SCRIPT_PATH_WORD = /\/|\.sh["']?$/;
const COMPLEX_WORD = /\$\(|`|<\(|\$\[|\$\{(?![A-Za-z_][A-Za-z0-9_]*\})/;
const namesStdin = ({ value, dynamic, raw = '' }) => {
  if (dynamic === true && SCRIPT_PATH_WORD.test(raw) && !COMPLEX_WORD.test(raw)) return false;
  return typeof value !== 'string' || dynamic === true || STDIN_SCRIPTS.has(value);
};

// True when the arguments of a shell with no -c name a script to run: a word that is not an option. A short option cluster with o or O
// takes the next word as its value (bash -euo pipefail), a cluster with s reads the standard input, and so does a word in namesStdin.
function namesScript(words, name) {
  let shortSeen = false;
  for (let index = 0; index < words.length; index += 1) {
    const { value } = words[index];
    if (value === '--') return index + 1 < words.length && !namesStdin(words[index + 1]);
    if (namesStdin(words[index])) return false;
    // A word that names no standard input and is not text (a script path with a variable) is the script.
    if (typeof value !== 'string') return true;
    const width = bashLongOptionWidth(value, name, shortSeen);
    if (width > 0) {
      index += width - 1;
      continue;
    }
    if (/^-[a-zA-Z]*s/.test(value)) return false;
    if (/^[-+][a-zA-Z]+$/.test(value)) shortSeen = true;
    if (SHELL_OPTIONS_WITH_VALUE.has(value) || (/^[-+][a-zA-Z]+$/.test(value) && /[oO]/.test(value))) index += 1;
    else if (!value.startsWith('-') && !value.startsWith('+')) return true;
  }
  return false;
}

// The one text as a list: empty when the text is not known (a word the reader cannot read).
const textList = (text) => (typeof text === 'string' ? [text] : []);

// A reading of the argument words of a shell: PLAIN before any short option, SEEN after one. The two differ only in the single-dash long
// options of bash and sh, which are options only before the first short option.
const PLAIN_READING = 1;
const SEEN_READING = 2;

// The shells whose o and O take the next word as their value, wherever they stand in the cluster (see clusterEnd).
const NEXT_WORD_OPTION_SHELLS = new Set(['sh', 'bash', 'dash']);

// The index of the word after one option cluster at index. In bash, sh and dash each o or O takes the next word as its value, so -oe pipefail and
// -oc pipefail take one word each. In the other shells an o or O with letters after it takes the rest of the word, and one that is the last
// letter takes the next word.
function clusterEnd(value, index, name) {
  if (NEXT_WORD_OPTION_SHELLS.has(name)) return index + 1 + (value.match(/[oO]/g) ?? []).length;
  const option = value.search(/[oO]/);
  return index + (option === -1 || option < value.length - 1 ? 1 : 2);
}

// The word a -c option runs: the first word from index that is not an option, and not the -- or - that ends the options. Bash reads options after
// -c too, so -c -e 'cmd' runs 'cmd', and -c -oe pipefail 'cmd' runs 'cmd' as well (see clusterEnd for the words an o or O takes).
function commandWordAfter(words, from, name) {
  let index = from;
  while (words[index]?.dynamic !== true && typeof words[index]?.value === 'string') {
    const { value } = words[index];
    if (value === '--' || value === '-') return words[index + 1];
    if (!/^[-+][a-zA-Z]+$/.test(value)) break;
    index = clusterEnd(value, index, name);
  }
  return words[index];
}

// The texts of a shell's argument words (see nestedTexts). A word the reader cannot read, or an expansion, may be a short option or no option:
// the reading before it goes on unchanged, and a reading after a short option is added. It is not taken as -c, so the word after it is not
// read as a text: that keeps a script call such as bash "$DIR/run.sh" "text" from reading its argument as a -c text. A -c option makes the
// first word after it that is neither an option nor -- or - the text, and ends its reading (see commandWordAfter). A single-dash long option
// (-rcfile) takes the next word as its value, so that word is not the text. A reading that runs out of words reads the standard input. Each
// word is visited once per reading, so the work is linear in the number of words.
function shellTexts(words, name, stdin) {
  const texts = [];
  // reached[at] holds the readings that arrive at word at. A reading can skip up to two words, so the array has two extra slots.
  const reached = new Uint8Array(words.length + 2);
  reached[0] = PLAIN_READING;
  for (let at = 0; at < words.length; at += 1) {
    const readings = reached[at];
    if (readings === 0) continue;
    const { value, dynamic } = words[at];
    if (typeof value !== 'string' || dynamic === true) {
      reached[at + 1] |= SEEN_READING | (readings & PLAIN_READING);
      continue;
    }
    for (const reading of [PLAIN_READING, SEEN_READING]) {
      if ((readings & reading) === 0) continue;
      const width = bashLongOptionWidth(value, name, reading === SEEN_READING);
      if (width > 0) reached[at + width] |= reading;
      else if (SHELL_OPTIONS_WITH_VALUE.has(value)) reached[at + 2] |= reading;
      else if (SHELL_COMMAND_OPTION.test(value)) texts.push(...textList(commandWordAfter(words, at, name)?.value));
      else if (/^[-+][A-Za-z]+$/.test(value)) reached[at + 1] |= SEEN_READING;
      else reached[at + 1] |= reading;
    }
  }
  // A reading that reaches the end of the words reads the standard input.
  if (reached[words.length] !== 0 || reached[words.length + 1] !== 0) texts.push(...textList(stdin));
  return texts;
}

// The shell texts a command runs: the -c texts of a shell or its standard input, the words of eval, or the -S text of env. Empty when the
// command runs no text of its own.
function nestedTexts(command) {
  const { names, name, args, argWords } = commandOf(command.words);
  if (names[0] === 'env') {
    const option = command.words.findIndex((word) => word.value === '-S');
    if (option !== -1) return textList(command.words[option + 1]?.value);
  }
  if (name === 'eval') return args.every((arg) => typeof arg === 'string') ? [args.join(' ')] : [];
  if (name === null || !SHELLS.has(name)) return [];
  // Without -c the shell reads its standard input, unless its arguments name a script to run.
  const stdin = namesScript(argWords, name) ? null : command.stdin;
  return [...new Set(shellTexts(argWords, name, stdin))];
}

// Reads a Bash text into pipelines: its own commands, the commands of its substitutions, and the commands of its bash -c texts.
// Returns false when the tokenizer reports an error (an unterminated quote), or when a bash -c text in it is unreadable: one
// nested deeper than MAX_NESTED is not read, so it counts as unreadable too.
function readBash(text, pipelines, scope) {
  // The reading of a text at one depth is kept in scope.memo, so a text that several commands hold is read once.
  const key = `${scope.depth}\n${text}`;
  let reading = scope.memo.get(key);
  if (reading === undefined) {
    const own = [];
    reading = { readable: readText(text, own, scope), pipelines: own };
    scope.memo.set(key, reading);
  }
  pipelines.push(...reading.pipelines);
  return reading.readable;
}

// The reading of one Bash text into pipelines (see readBash).
function readText(text, pipelines, scope) {
  const parsed = tokenizeBash(text);
  if (parsed.errors.length > 0) return false;
  const found = [];
  collect(parsed.tokens, text, bodiesOf(parsed.heredocs), found, scope);
  walkBashParts(parsed.tokens, (part) => {
    if (!part.tokens) return;
    if (part.kind === 'backtick') collect(part.tokens, part.text.replace(/\\([`\\$])/g, '$1'), bodiesOf(part.heredocs), found, scope);
    else collect(part.tokens, text, bodiesOf(parsed.heredocs), found, scope);
  });
  let readable = true;
  for (const pipeline of found) {
    pipelines.push(pipeline);
    for (const command of pipeline) {
      for (const inner of nestedTexts(command)) {
        if (scope.depth >= MAX_NESTED || !readBash(inner, pipelines, { ...scope, depth: scope.depth + 1 })) {
          pipelines.push([{ words: [{ value: null, dynamic: true, subFetch: false }], targets: [], inputs: [], stdin: null }]);
          readable = false;
        }
      }
    }
  }
  return readable;
}

// The pipelines of a Bash text (see readBash). unreadable is true when the tokenizer cannot read the text.
export function bashPipelines(text) {
  const pipelines = [];
  const readable = readBash(text, pipelines, { depth: 0, memo: new Map() });
  return { pipelines, unreadable: !readable };
}

// The text a hit log keeps of a Bash call: the names of its commands, never their arguments, so a token in an argument is not written
// down. An unreadable text is kept as its byte count only.
export function bashLogText(bash, text) {
  if (bash.unreadable) return `<unreadable command, ${Buffer.byteLength(text, 'utf8')} bytes>`;
  const names = [];
  for (const pipeline of bash.pipelines) {
    for (const command of pipeline) {
      const { name } = commandOf(command.words);
      if (name) names.push(name);
    }
  }
  return names.join(' ').slice(0, 300);
}

// Each simple command of a Bash text as commandOf reads it, with the heredoc text of its text.
function* eachCommand(bash) {
  if (!bash) return;
  for (const pipeline of bash.pipelines) {
    for (const command of pipeline) {
      yield { ...commandOf(command.words), stdin: command.stdin, targets: command.targets, inputs: command.inputs };
    }
  }
}

function findCommand(bash, predicate) {
  for (const command of eachCommand(bash)) {
    if (predicate(command)) return command;
  }
  return null;
}

const ALLOW = Object.freeze({ decision: 'allow', reason: '' });
const deny = (reason) => ({ decision: 'deny', reason });
const isRecursiveFlag = (arg) => arg === '--recursive' || (typeof arg === 'string' && /^-[^-]/.test(arg) && /[rR]/.test(arg));
const isRmTarget = (arg) => arg !== '--' && (arg === null || !arg.startsWith('-'));

// The options of docker that take a value as the next word (docker -H host rm).
const DOCKER_OPTIONS_WITH_VALUE = new Set(['-H', '--host', '-c', '--context', '-l', '--log-level', '--config', '--tlscacert', '--tlscert', '--tlskey']);

// The options of docker compose that take a value as the next word (docker compose -f file rm, docker compose -p name rm).
const COMPOSE_OPTIONS_WITH_VALUE = new Set(['-f', '--file', '-p', '--project-name', '--project-directory', '--profile', '--env-file', '--ansi', '--parallel', '--progress']);
// The docker objects whose rm subcommand removes containers, volumes, images or networks.
const DOCKER_RM_GROUPS = new Set(['container', 'volume', 'image', 'network']);

// The index of the subcommand in args: its first word that is neither an option nor the value of one from valueOptions. -1 when there is
// none; null when a word is unknown.
function subcommandIndex(args, valueOptions) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (typeof arg !== 'string') return null;
    if (valueOptions.has(arg)) index += 1;
    else if (!arg.startsWith('-')) return index;
  }
  return -1;
}

// The words after the rm that docker runs itself: docker rm, docker container|volume|image|network rm, docker compose rm (its global
// options skipped). Null when docker runs no rm of its own: an rm that docker exec or docker run starts in a container is not docker's.
function dockerRmArgs(args) {
  const index = subcommandIndex(args, DOCKER_OPTIONS_WITH_VALUE);
  if (index === null || index === -1) return null;
  const name = args[index];
  const rest = args.slice(index + 1);
  if (name === 'rm') return rest;
  if (DOCKER_RM_GROUPS.has(name)) return rest[0] === 'rm' ? rest.slice(1) : null;
  if (name !== 'compose') return null;
  const sub = subcommandIndex(rest, COMPOSE_OPTIONS_WITH_VALUE);
  return sub === null || sub === -1 || rest[sub] !== 'rm' ? null : rest.slice(sub + 1);
}

// True when a docker rm is forced: --force, or a short option cluster that holds f (-f, -fv).
const isDockerForce = (arg) => typeof arg === 'string' && (arg === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg));

// find runs a recursive rm with -exec or -execdir: the paths it removes are the ones find prints, which this reading does not know.
const findExecRemovesRecursively = (args) => {
  const start = args.findIndex((arg) => arg === '-exec' || arg === '-execdir' || arg === '-ok' || arg === '-okdir');
  if (start === -1) return false;
  const run = args.slice(start + 1);
  return run.includes('rm') && run.some(isRecursiveFlag);
};

// True when a chmod mode gives write permission to others: an octal mode with the write bit for others, or a symbolic clause that adds or
// sets write for others (o or a; with no who list only =w counts, as the umask takes the write bit away from others for +w). Every comma-separated clause counts, so u+rwx,o+w is refused.
function grantsWorldWrite(mode) {
  if (/^[0-7]{3,4}$/.test(mode)) return (Number.parseInt(mode, 8) & 0o002) !== 0;
  return mode.split(',').some((clause) => {
    const match = /^([ugoa]*)((?:[-+=][rwxXst]*)+)$/.exec(clause);
    if (match === null || !/^$|[oa]/.test(match[1])) return false;
    // With no who list the umask takes the write bit away from others, so +w alone does not grant it; a set (=w) still counts.
    return [...match[2].matchAll(/([-+=])([rwxXst]*)/g)].some(
      ([, op, perms]) => op !== '-' && perms.includes('w') && (match[1] !== '' || op === '='),
    );
  });
}

// The last part of a path, with a Windows separator as well as a slash.
const baseName = (path) => path.split(/[\\/]/).pop();

const isEnvFile = (path) => {
  const base = baseName(path);
  return (base === '.env' || base.startsWith('.env.')) && !base.endsWith('.example');
};

// The project root of a call: the nearest ancestor of cwd that holds a .git entry, or cwd when there is none. The home directory is
// never a project root, so a dotfiles repository in ~ does not make the user's own switch files repository files.
export function projectRootOf(cwd, home = homedir()) {
  const start = resolve(cwd);
  let dir = start;
  while (dir !== home) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return start;
}

// The real path of the project root, so a symlink inside the project that points outside it is outside the project.
function realProjectRoot(cwd) {
  const root = projectRootOf(cwd);
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

const insideDirectory = (path, directory) => {
  const rel = relative(directory, path);
  return rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel));
};

const BASH = ['Bash'];
const WRITE = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

const policy = (name, category, tools, description, decide) => ({ name, category, description, events: ['PreToolUse'], tools, decide });

export const POLICIES = [
  policy('block-sudo', 'privilege', BASH, 'Refuses sudo, also behind env, timeout or an assignment, and inside bash -c.', ({ bash }) =>
    findCommand(bash, (c) => c.names.includes('sudo')) ? deny('sudo runs the command as another user') : ALLOW,
  ),
  policy(
    'block-rm-rf',
    'destructive',
    BASH,
    'Refuses a recursive rm, except for the directories directly under the working directory that the policy allows (node_modules, dist, build, .next, __pycache__, coverage, .turbo by default).',
    ({ bash, cwd, params }) => {
      const exempt = Array.isArray(params.allow) ? params.allow : RM_EXEMPT;
      for (const c of eachCommand(bash)) {
        if (c.name === 'rm' && c.names.includes('xargs') && c.args.some(isRecursiveFlag)) {
          return deny('recursive rm behind xargs is refused: its targets are not known');
        }
        if (c.name === 'find' && findExecRemovesRecursively(c.args)) {
          return deny('recursive rm run by find -exec is refused: its targets are not known');
        }
        if (c.name !== 'rm' || !c.args.some(isRecursiveFlag)) continue;
        const refused = c.args.find(
          (arg) => isRmTarget(arg) && (arg === null || !exempt.some((name) => resolve(cwd, arg) === resolve(cwd, name))),
        );
        if (refused !== undefined) {
          const target = refused === null ? 'a path the guard cannot read' : `"${refused}"`;
          return deny(`recursive rm of ${target} is refused; the directories it may remove are ${exempt.join(', ') || 'none'}`);
        }
      }
      return ALLOW;
    },
  ),
  policy(
    'block-sql-destructive',
    'destructive',
    BASH,
    'Refuses SQL that drops, truncates or deletes without WHERE, given to psql, mysql, mariadb or sqlite3.',
    ({ bash }) => {
      for (const pipeline of bash?.pipelines ?? []) {
        for (const [index, command] of pipeline.entries()) {
          const client = commandOf(command.words);
          if (!SQL_CLIENTS.has(client.name)) continue;
          // What echo or printf writes into the same pipeline is the input the client reads, so it is read as SQL too.
          const piped = pipeline.slice(0, index).flatMap((prev) => {
            const { name, args } = commandOf(prev.words);
            return name === 'echo' || name === 'printf' ? args : [];
          });
          const text = [...piped, ...client.args, command.stdin].filter((value) => typeof value === 'string').join('\n');
          // Each statement is checked alone: a WHERE in another statement does not excuse a DELETE.
          if (text.split(';').some((statement) => SQL_DESTRUCTIVE.test(statement))) {
            return deny('SQL that drops, truncates or deletes without WHERE');
          }
        }
      }
      return ALLOW;
    },
  ),
  policy(
    'block-curl-pipe-sh',
    'remote',
    BASH,
    'Refuses input piped into a shell or an interpreter, such as curl ... | sh, and a download run through $(...) or <(...) in a shell.',
    ({ toolInput, bash }) => {
      const reason = 'input piped into a shell or an interpreter runs code nobody read; save it to a file and read it first';
      const isRunner = (command) => RUNNERS.has(commandOf(command.words).name);
      if (CAT_TO_INTERPRETER.test(typeof toolInput?.command === 'string' ? toolInput.command : '')) return ALLOW;
      for (const pipeline of bash?.pipelines ?? []) {
        if (pipeline.slice(1).some(isRunner)) return deny(reason);
      }
      // A shell or an interpreter whose word or input runs a download in a substitution: bash -c "$(curl ...)", bash <(curl ...),
      // bash < <(curl ...), bash <<< "$(curl ...)". A word that only names a download (python3 fetch.py) is not one.
      const runsDownload = (bash?.pipelines ?? []).some((pipeline) =>
        pipeline.some((command) => isRunner(command) && [...command.words, ...command.inputs].some((word) => word.subFetch)),
      );
      return runsDownload ? deny(reason) : ALLOW;
    },
  ),
  policy(
    'block-var-exec',
    'remote',
    BASH,
    'Refuses a command whose name comes from a variable or a substitution, such as $CMD arg.',
    ({ bash }) => (findCommand(bash, (c) => c.word?.dynamic === true) ? deny('the command name comes from a variable or a substitution') : ALLOW),
  ),
  policy('block-chmod-777', 'permissions', BASH, 'Refuses chmod that makes a file world-writable (777, a+rwx).', ({ bash }) =>
    findCommand(bash, (c) => c.name === 'chmod' && c.args.some((arg) => typeof arg === 'string' && grantsWorldWrite(arg)))
      ? deny('chmod makes the file writable by everyone')
      : ALLOW,
  ),
  policy('infra-kubectl-delete', 'destructive', BASH, 'Destructive: kubectl delete.', ({ bash }) =>
    findCommand(bash, (c) => c.name === 'kubectl' && c.args.includes('delete')) ? deny('kubectl delete removes cluster objects') : ALLOW,
  ),
  policy('infra-terraform-destroy', 'destructive', BASH, 'Destructive: terraform destroy.', ({ bash }) =>
    findCommand(bash, (c) => c.name === 'terraform' && c.args.some((arg) => arg === 'destroy' || arg === '-destroy'))
      ? deny('terraform destroy removes the infrastructure of the state')
      : ALLOW,
  ),
  policy('infra-docker-destroy', 'destructive', BASH, 'Destructive: docker rm -f and docker system prune.', ({ bash }) =>
    findCommand(
      bash,
      (c) =>
        c.name === 'docker' &&
        ((dockerRmArgs(c.args)?.some(isDockerForce) ?? false) || (c.args.includes('system') && c.args.includes('prune'))),
    )
      ? deny('docker rm -f or docker system prune removes containers, images or volumes')
      : ALLOW,
  ),
  policy('infra-cloud-delete', 'destructive', BASH, 'Destructive: delete and remove calls of the aws, gcloud and az CLIs.', ({ bash }) =>
    findCommand(
      bash,
      (c) =>
        CLOUD_CLIS.has(c.name) &&
        c.args.some((arg) => typeof arg === 'string' && (CLOUD_DELETE_WORDS.has(arg) || arg.startsWith('delete-'))),
    )
      ? deny('a cloud CLI delete or remove call deletes resources')
      : ALLOW,
  ),
  policy(
    'protect-env-files',
    'secrets',
    ['Read', 'Edit', 'Write', 'MultiEdit', 'Grep', 'Bash'],
    'Refuses Read, Edit, Write, Grep and Bash access to .env files; .env.example is allowed.',
    ({ toolName, toolInput, bash }) => {
      if (toolName === 'Bash') {
        for (const c of eachCommand(bash)) {
          const arg = [...c.args, ...c.targets, ...c.inputs.map((input) => input.value)].find(
            (value) => typeof value === 'string' && isEnvFile(value),
          );
          if (arg !== undefined) return deny(`the secrets file ${baseName(arg)} is refused`);
        }
        return ALLOW;
      }
      const path = [toolInput.file_path, toolInput.path].find((value) => typeof value === 'string' && isEnvFile(value));
      if (path !== undefined) return deny(`the secrets file ${baseName(path)} is refused`);
      // A Grep glob such as .env* searches the env files, so it is refused as well.
      const glob = toolName === 'Grep' ? toolInput.glob : undefined;
      return typeof glob === 'string' && ENV_GLOB.test(glob) ? deny(`the glob ${glob} names the secrets files`) : ALLOW;
    },
  ),
  policy('block-outside-project', 'workspace', WRITE, 'Refuses writes that reach outside the project root.', ({ toolInput, cwd }) => {
    const path = WRITE_PATH_FIELDS.map((field) => toolInput[field]).find((value) => typeof value === 'string' && value.trim() !== '');
    if (path === undefined) return ALLOW;
    const real = walkKernelPath(path, cwd);
    return real === null || !insideDirectory(real, realProjectRoot(cwd)) ? deny('the write reaches outside the project root') : ALLOW;
  }),
  policy(
    'warn-package-manager',
    'advice',
    BASH,
    'Tells the model to use pnpm when npm install runs in a project with pnpm-lock.yaml.',
    ({ bash, cwd }) =>
      findCommand(bash, (c) => c.name === 'npm' && ['install', 'i', 'add'].includes(c.args[0]) && existsSync(join(projectRootOf(cwd), 'pnpm-lock.yaml')))
        ? { decision: 'instruct', reason: 'this project has pnpm-lock.yaml: use pnpm (pnpm install, pnpm add) instead of npm' }
        : ALLOW,
  ),
];
