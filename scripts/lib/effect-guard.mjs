// PreToolUse guard of the effect acceptance rules: a call that a rule of .omc/effect-accept.json covers is denied, so the
// effect is performed by effect_commit through the provider (or by the owner), never by the model's own tool call. The
// rules file itself is owner-managed: a model call that writes it or the file it links to is denied, and so is a call
// that would remove or forge the journal records it relies on.

import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { decodedWordValue, tokenizeBash, walkBashParts } from './shell-parse.mjs';
import { EFFECT_ACCEPT_RULES_FILE, findProtectedRule, isEffectRulesWrite, isGuardedToolName, loadEffectAcceptRules } from './effect-accept.mjs';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);
/** A tool name that can rewrite a path, including ast_grep_replace and an MCP write tool. */
const MUTATING_TOOL = /(write|edit|replace|patch|delete|remove|move|rename|apply|append|create)/i;
/**
 * A shell command that can replace, remove or redirect content. Used only together with a protected path. These names are
 * not common words, so they count anywhere in the command. The PowerShell names move-item, rename-item and tee-object also
 * match through their verb (move, rename, tee).
 */
const WRITE_OR_REMOVE =
  /(\b(?:rm|rmdir|unlink|mv|move|ren|rename|del|erase|rd|truncate|write|set-content|out-file|new-item|clean|remove-item|tee|cp|touch|sed|perl|python|node|open|copy-item|add-content|clear-content|move-item|rename-item|tee-object)\b|>>?)/i;
/**
 * The start of a command: the beginning, after an operator, after a PowerShell `$name =`, then an optional quote and any
 * sudo or env, which may be named by a path (`/usr/bin/env`), with its options and assignments. A word after this start is in
 * command position.
 */
const COMMAND_START = /(?:^|[;|&(){}\r\n]|\$[\w:]+\s*=)\s*['"]?(?:(?:[^\s;|&(){}'"]*[\\/])?(?:sudo|env)(?:\s+-\S+|\s+\w+=\S+)*\s+)*/.source;
/**
 * Write verbs that are also ordinary words (copy, install, ln, dd, rsync): they count only in command position, so
 * `ls -ln .omc` or `grep install .omc/` is not a write.
 */
const COMMAND_WRITE_WORD = new RegExp(`${COMMAND_START}(?:copy|install|ln|dd|rsync)(?![\\w-])`, 'i');
/**
 * `find` with `-delete` removes what it matches, so it is a write when its command names the journal. Like the words above, it
 * counts only in command position: `find .omc/state -name x` without `-delete` is a read.
 */
const FIND_DELETE = new RegExp(`${COMMAND_START}find\\b[^;|&\\r\\n]*\\s-delete(?![\\w-])`, 'i');
/**
 * The short PowerShell write aliases. They count only in command position, so a bare word `ac` or `sc` in a PowerShell
 * argument or in a Bash command is not a write.
 */
const POWERSHELL_WRITE_ALIAS = new RegExp(`${COMMAND_START}(?:cpi|ac|sc|ni|mi|ri|clc|rni)\\b`, 'i');

/**
 * A .NET write in PowerShell: a static method of System.IO that writes (`[IO.File]::OpenWrite(`, `::Create(`, `::Copy(`, `::WriteAllText(`), an instance
 * write (`.Write(`) or a constructor (`[IO.StreamWriter]::new(`); `New-Object` is read by newObjectWrites. A bare word such as `writer` is not one. `Replace` counts only as a static `[IO.File]::Replace`, and `OpenRead` and `OpenText` are reads.
 */
const DOTNET_WRITE = /(?:::|\.)(?:write|append|open(?!read\b|text\b)|create|copy|move|delete|setattributes)\w*\s*\(|\[(?:system\.)?io\.file\]::replace\s*\(|\[(?:system\.)?io\.[\w.]+\]::new\s*\(/i;

/** The System.IO types that cannot write a file: the readers, and the memory or string buffers. Every other System.IO type writes. */
const IO_NON_WRITING_TYPES = new Set(['streamreader', 'binaryreader', 'stringreader', 'textreader', 'memorystream', 'stringwriter']);
/** A System.IO type name as New-Object names it, with or without the System prefix. */
const IO_TYPE_NAME = /^(?:system\.)?io\.([\w.+]+)$/;
/** The New-Object parameters by full name; `args` is an alias of ArgumentList. */
const NEW_OBJECT_PARAMETERS = [
  'typename', 'comobject', 'argumentlist', 'property', 'strict', 'force', 'erroraction', 'errorvariable', 'warningaction', 'warningvariable',
  'informationaction', 'informationvariable', 'outvariable', 'outbuffer', 'pipelinevariable', 'progressaction', 'verbose', 'debug',
];
/** The New-Object parameters that take their value in the next word, unless the value follows a colon in the same word. */
const NEW_OBJECT_VALUE_PARAMETERS = new Set([
  'property', 'erroraction', 'errorvariable', 'warningaction', 'warningvariable', 'informationaction', 'informationvariable', 'outvariable',
  'outbuffer', 'pipelinevariable', 'progressaction',
]);
/** A New-Object parameter word, `-Name` or `-Name:value`: the name and the value after the colon. */
const NEW_OBJECT_NAMED = /^-([A-Za-z][\w-]*)(?::([\s\S]*))?$/;

/** The parameter a New-Object name selects: an exact name, the `args` alias, or the one parameter it starts. Undefined when unknown or ambiguous. */
function newObjectParameter(name) {
  const lower = name.toLowerCase();
  if (lower === 'args') return 'argumentlist';
  if (NEW_OBJECT_PARAMETERS.includes(lower)) return lower;
  const found = NEW_OBJECT_PARAMETERS.filter((param) => param.startsWith(lower));
  return found.length === 1 ? found[0] : undefined;
}

/**
 * The argument words of a New-Object call that starts at `start`: quoted text stays in one word, and the call ends at an unquoted `;`,
 * `|`, `&` or line break.
 */
function newObjectWords(command, start) {
  const words = [];
  let word = '';
  let quote = '';
  for (let i = start; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      word += ch;
      if (ch === quote) quote = '';
    } else if (ch === "'" || ch === '"') {
      word += ch;
      quote = ch;
    } else if (ch === ';' || ch === '|' || ch === '&' || ch === '\r' || ch === '\n') {
      break;
    } else if (/\s/.test(ch)) {
      if (word !== '') words.push(word);
      word = '';
    } else {
      word += ch;
    }
  }
  if (word !== '') words.push(word);
  return words;
}

/**
 * The words that name the type of a New-Object call: the value of -TypeName or -ComObject, else the first word that no parameter takes.
 * The values of -ArgumentList are not types.
 */
function newObjectTypeWords(words) {
  const types = [];
  let typeBound = false;
  // What the next word is: a type, a value to skip, or ArgumentList values that run to the next parameter.
  let takes;
  for (const word of words) {
    const named = NEW_OBJECT_NAMED.exec(word);
    if (named) {
      const param = newObjectParameter(named[1]);
      const inline = named[2] !== undefined;
      takes = undefined;
      if (param === 'typename' || param === 'comobject') {
        typeBound = true;
        if (inline) types.push(named[2]);
        else takes = 'type';
      } else if (param === 'argumentlist') {
        if (!inline) takes = 'array';
      } else if (NEW_OBJECT_VALUE_PARAMETERS.has(param) && !inline) {
        takes = 'value';
      }
      continue;
    }
    if (takes === 'array') continue;
    const next = takes;
    takes = undefined;
    if (next === 'type') types.push(word);
    else if (next === undefined && !typeBound) {
      typeBound = true;
      types.push(word);
    }
  }
  return types;
}

/** A word with its quotes removed: one pair of single quotes, or one pair of double quotes that holds no `$` and no backtick. */
function unquote(word) {
  const single = /^'([^']*)'$/.exec(word);
  if (single) return single[1];
  const double = /^"([^"$`]*)"$/.exec(word);
  return double ? double[1] : word;
}

/** Whether a New-Object type word is a plain type name: not a variable, an expression or a bracketed literal. */
function isPlainTypeName(word) {
  return /^[A-Za-z_][\w.+]*$/.test(unquote(word));
}

/** Whether a New-Object word names a System.IO type that writes. The `-opt:` prefix, the quotes and the brackets around the name are read away. */
function namesWritingIoType(word) {
  const text = unquote(word.replace(/^-[A-Za-z][\w-]*:/, '')).replace(/^[[(]+|[\])]+$/g, '').toLowerCase();
  const io = IO_TYPE_NAME.exec(text);
  return io !== null && !IO_NON_WRITING_TYPES.has(io[1]);
}

/**
 * Whether a PowerShell text has a New-Object call that writes: one of its words names a System.IO type that writes, or its type is a
 * variable or an expression that cannot be read. The whole argument list is read, so the parameter order, a prefix of a parameter name,
 * a common parameter before the type and the `-opt:value` form do not hide the type.
 */
function newObjectWrites(command) {
  for (const match of command.matchAll(/(?<![\w-])new-object(?![\w-])/gi)) {
    const words = newObjectWords(command, match.index + match[0].length);
    if (words.some(namesWritingIoType)) return true;
    if (newObjectTypeWords(words).some((word) => !isPlainTypeName(word))) return true;
  }
  return false;
}

// A script interpreter: its command takes the .NET write names as PowerShell does.
const INTERPRETER_CALL = new RegExp(`${COMMAND_START}(?:command\\s+(?:-\\w+\\s+)*)?(?:[^\\s;|&()'"]*[\\\\/])?(?:python3?|ruby|perl|julia|php|lua|deno|bun|node|pwsh|powershell)(?![\\w-])`, 'i');

/** Whether a shell command has a write verb: the shared names anywhere, the others only in command position, the .NET writes and New-Object calls in PowerShell and in an interpreter. */
function hasWriteVerb(toolName, command) {
  if (WRITE_OR_REMOVE.test(command) || COMMAND_WRITE_WORD.test(command) || FIND_DELETE.test(command)) return true;
  if (toolName === 'PowerShell' && POWERSHELL_WRITE_ALIAS.test(command)) return true;
  if (toolName !== 'PowerShell' && !INTERPRETER_CALL.test(command)) return false;
  return DOTNET_WRITE.test(command) || newObjectWrites(command);
}

/** The real path when it exists, following links; undefined for a missing path or a broken link. */
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isWithin(parent, path) {
  const rel = relative(parent, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Whether `target` is an existing directory that contains `path`; a recursive tool would reach the protected file there. */
function isDirectoryAncestor(target, path) {
  const real = canonicalPath(target);
  if (real === undefined) return false;
  try {
    if (!statSync(real).isDirectory()) return false;
  } catch {
    return false;
  }
  return isWithin(real, path);
}

function resolvedTarget(path, baseDir) {
  return isAbsolute(path) ? path : resolve(baseDir, path);
}

/**
 * The path tokens of a shell command. A PowerShell path separates with `\`, so `\` becomes `/` before a trailing glob is
 * removed: `.omc\state\*` names the state directory.
 */
function shellTokens(command) {
  return command
    .split(/[\s'"`;&|()<>]+/)
    .filter(Boolean)
    .map((token) => token.replace(/\\/g, '/').replace(/\/\*+$/, '').replace(/\/+$/, ''));
}

/** A prefix that names the operand of a command: `of=` (dd), `--option=` (GNU), `-Name:` (PowerShell). */
const OPERAND_PREFIX = /^(?:of=|--[\w-]+=|-[A-Za-z][\w-]*:)/;
/** The download commands: curl and wget, which write the file that an output option names. */
const DOWNLOAD_VERBS = new Set(['curl', 'wget']);

const CD_VERBS = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl']);
/** The commands that remove, move or rename a path. The verb is the command word, so a flag such as `--rm` is not one. */
const REMOVAL_VERBS = new Set(['rm', 'rmdir', 'unlink', 'mv', 'move', 'ren', 'rename', 'del', 'erase', 'rd', 'remove-item', 'move-item', 'ri', 'rmtree', 'rmsync', 'rmdirsync', 'unlinksync', 'renamesync']);
/** The commands that move a path: the source leaves its place and the destination is written. */
const MOVE_VERBS = new Set(['mv', 'move', 'ren', 'rename', 'move-item', 'rename-item']);
/** The commands that write a file. A redirection with `>` writes too. */
const WRITE_VERBS = new Set(['tee', 'cp', 'touch', 'truncate', 'sed', 'perl', 'python', 'python3', 'node', 'set-content', 'add-content', 'out-file', 'new-item', 'copy-item', 'install', 'ln', 'dd', 'rsync', 'copy', 'tar', 'unzip', 'zip']);
/** Reserved words and prefixes that may stand before the command word without being it. */
const PREFIX_WORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'time', 'command', 'builtin']);
/** The prefixes whose option words (`command -v`, `time -p`) stand before the command word. */
const OPTION_PREFIXES = new Set(['command', 'builtin', 'time']);
/** The commands that run another command: the options and numbers after them (`nice -n 5`, `timeout 60`) stand before it. */
const WRAPPER_PREFIXES = new Set(['sudo', 'env', 'nohup', 'nice', 'timeout']);
/** The options of each wrapper that take their value in the next word (`sudo -u root`, `env -C dir`, `timeout -s KILL 5`). */
const WRAPPER_VALUE_OPTIONS = new Map([
  ['sudo', new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-R', '-t', '-U', '-T'])],
  ['env', new Set(['-u', '-C'])],
  ['timeout', new Set(['-s', '-k'])],
]);
/** The long options of each wrapper that take their value in the next word (`sudo --user root`); `--user=root` takes it attached. */
const WRAPPER_LONG_VALUE_OPTIONS = new Map([
  ['sudo', new Set(['--user', '--group', '--chdir', '--chroot', '--host', '--prompt', '--role', '--type', '--other-user', '--command-timeout', '--close-from'])],
  ['env', new Set(['--unset', '--chdir'])],
  ['timeout', new Set(['--signal', '--kill-after'])],
]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'eval']);
/** The shell option that names the script to run: `-c`, or a cluster that ends or contains it such as `-lc` or `-ec`. */
const SHELL_C_OPTION = /^-[A-Za-z]*c[A-Za-z]*$/;
/** Text that names an `.omc` directory or the effect journal directory. */
const STATE_TEXT = /\.omc|state[\\/]effects/i;
const HEREDOC_OPERATORS = new Set(['<<', '<<-']);
/** Bounds the shell texts read from substitutions and `sh -c` scripts of one call. */
const MAX_SHELL_TEXTS = 64;
/** The variables the guard reads: $HOME, $PWD and their braced forms. Any other `$` is an expansion it cannot read. */
const READABLE_VARIABLE = /\$\{(HOME|PWD)\}|\$(HOME|PWD)(?!\w)/g;

/**
 * The value of a word with $HOME, $PWD and a leading ~ replaced, where `dir` is the directory the word is read in; undefined when the
 * word holds another expansion (a variable, a command substitution, `~user`) whose value the guard cannot read.
 */
function readWord(word, dir) {
  const home = homedir();
  const expanded = word
    .replace(READABLE_VARIABLE, (_, braced, bare) => ((braced ?? bare) === 'HOME' ? home : dir))
    .replace(/^~(?=[/\\]|$)/, () => home);
  return /[$`]|^~/.test(expanded) ? undefined : expanded;
}

/**
 * The value of a word of a shell text: quotes removed, expansions as written; the written text when the word does not decode.
 * A PowerShell word keeps its backslashes (PowerShell has no escape character) and reads each one as a path separator `/`.
 */
function wordOf(word, src, powershell) {
  if (powershell) return src.slice(word.start, word.end).replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/\\/g, '/');
  return decodedWordValue(word, src) ?? src.slice(word.start, word.end);
}

/** The name of a command word without its directory or .exe suffix: `/bin/rm` is `rm`, `curl.exe` is `curl`. */
function commandName(word) {
  return word.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
}

/**
 * The words a wrapper option takes: the option itself, and the next word when a value letter ends a short cluster (`-nu root`, `-vs KILL`)
 * or the long option takes its value in the next word (`--user root`). A digit or a plain word is one word.
 */
function wrapperOptionWidth(word, wrapper) {
  if (!word.startsWith('-')) return 1;
  if (word.startsWith('--')) return WRAPPER_LONG_VALUE_OPTIONS.get(wrapper)?.has(word) ? 2 : 1;
  const values = WRAPPER_VALUE_OPTIONS.get(wrapper);
  for (let i = 1; i < word.length; i++) {
    if (values?.has(`-${word[i]}`)) return i === word.length - 1 ? 2 : 1;
  }
  return 1;
}

/**
 * A simple command: its words without the reserved words, assignments and option words before the command word, and its redirections.
 * A wrapper (`sudo`, `env`, `nohup`, `nice`, `timeout 60`) and the options and numbers after it are set aside: the command it runs is the verb.
 */
function commandAt(words, targets) {
  let k = 0;
  let wrapper;
  const skipped = [];
  while (k < words.length) {
    const word = words[k];
    if (wrapper !== undefined && (word.startsWith('-') || /^\d/.test(word))) {
      const width = wrapperOptionWidth(word, wrapper);
      skipped.push(...words.slice(k, k + width));
      k += width;
      continue;
    }
    if (WRAPPER_PREFIXES.has(commandName(word))) {
      wrapper = commandName(word);
      k += 1;
      continue;
    }
    const option = k > 0 && OPTION_PREFIXES.has(words[k - 1]) && word.startsWith('-');
    if (!PREFIX_WORDS.has(word) && !ASSIGNMENT.test(word) && !option) break;
    k += 1;
  }
  const rest = words.slice(k);
  return {
    verb: commandName(rest[0] ?? ''),
    word: rest[0] ?? '',
    args: rest.slice(1),
    values: [...rest, ...skipped, ...targets.map((target) => target.value)],
    targets,
    plain: k === 0,
  };
}

/** The simple commands of one shell text, in source order. A here-document body is not in the tokens, so it is not a command. */
function simpleCommands(src, tokens, powershell) {
  const commands = [];
  let words = [];
  let targets = [];
  const flush = () => {
    if (words.length > 0 || targets.length > 0) commands.push(commandAt(words.map((word) => wordOf(word, src, powershell)), targets));
    words = [];
    targets = [];
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'word') {
      words.push(token);
    } else if (token.type === 'redir') {
      if (HEREDOC_OPERATORS.has(token.value)) continue;
      const target = tokens[i + 1];
      if (target?.type === 'word') {
        const value = wordOf(target, src, powershell);
        // PowerShell's $null is its null sink, as /dev/null is in bash.
        targets.push({ op: token.value, value: powershell && value.toLowerCase() === '$null' ? '/dev/null' : value });
        i += 1;
      }
    } else if (token.type === 'op') {
      flush();
    }
  }
  flush();
  return commands;
}

/**
 * The simple commands a shell text runs, in source order: those of the text, then those of each command substitution, process
 * substitution, backquote and `sh -c` or `eval` script in it. A here-document body is data, not a command.
 */
function commandsOf(command, powershell) {
  const commands = [];
  const texts = [command];
  for (let i = 0; i < texts.length && i < MAX_SHELL_TEXTS; i += 1) {
    const src = texts[i];
    const { tokens } = tokenizeBash(src);
    // A substitution nested in another one is read with its parent, so only the outermost ones are read here.
    walkBashParts(tokens, (part, ancestors) => {
      if (ancestors.some((ancestor) => ancestor.kind === 'cmdsub' || ancestor.kind === 'procsub' || ancestor.kind === 'backtick')) return;
      if (part.kind === 'cmdsub' || part.kind === 'procsub') texts.push(src.slice(part.start + 2, part.closed ? part.end - 1 : part.end));
      else if (part.kind === 'backtick') texts.push(part.text);
    });
    for (const c of simpleCommands(src, tokens, powershell)) {
      commands.push(c);
      if (!SHELL_WRAPPERS.has(c.verb)) continue;
      const at = c.args.findIndex((arg) => SHELL_C_OPTION.test(arg));
      const script = c.verb === 'eval' ? c.args.join(' ') : at >= 0 ? c.args[at + 1] : undefined;
      if (script !== undefined) texts.push(script);
    }
  }
  return commands;
}

/** The curl short options that take a value: the rest of a cluster after one is its value, so `-XDELETE` is -X with DELETE. */
const CURL_VALUE_LETTERS = new Set('AbcCdDeEFHKmoPQrtTuUwxXyYz');
/** The curl long options that take a value, after `=` or in the next word. */
const CURL_VALUE_LONGS = new Set([
  '--alt-svc',
  '--etag-save',
  '--hsts',
  '--libcurl',
  '--output',
  '--output-dir',
  '--cookie-jar',
  '--dump-header',
  '--stderr',
  '--trace',
  '--trace-ascii',
  '--user-agent',
  '--connect-timeout',
  '--max-time',
  '--retry',
  '--referer',
  '--cacert',
  '--cert',
  '--key',
]);
/** The curl options that save their value as a file; `-` is stdout, not a file. */
const CURL_FILE_OPTIONS = new Set(['o', 'c', 'D', '--output', '--output-dir', '--cookie-jar', '--dump-header', '--stderr', '--trace', '--trace-ascii', '--alt-svc', '--etag-save', '--hsts', '--libcurl']);
/** The curl options that save a file under its remote name: -O, --remote-name and --remote-name-all. */
const CURL_REMOTE_NAME_OPTIONS = new Set(['O', '--remote-name', '--remote-name-all']);
/** The wget short options that take a value; `-O-` is -O with `-`. */
const WGET_VALUE_LETTERS = new Set('aABDeiIlOoPQRtTUwX');
const WGET_VALUE_LONGS = new Set(['--output-file', '--output-document', '--append-output', '--save-cookies', '--warc-file']);
/** The wget options that write a file whatever the output document: the log (-o, -a), the cookie file and a WARC archive. */
const WGET_LOG_OPTIONS = new Set(['o', 'a', '--output-file', '--append-output', '--save-cookies', '--warc-file']);
/** The wget long options that take no value, so a word after them is not theirs. Any other long option may take the next word as its value. */
const WGET_FLAG_LONGS = new Set([
  '--adjust-extension', '--ask-password', '--auth-no-challenge', '--background', '--backup-converted', '--content-disposition',
  '--content-on-error', '--continue', '--convert-file-only', '--convert-links', '--debug', '--delete-after',
  '--follow-ftp', '--force-directories', '--force-html', '--ftps-clear-data-connection', '--ftps-fallback-to-ftp', '--ftps-implicit',
  '--ftps-resume-ssl', '--help', '--https-only', '--ignore-case', '--ignore-length',
  '--inet4-only', '--inet6-only', '--keep-session-cookies', '--mirror', '--no-cache', '--no-clobber', '--no-directories', '--no-host-directories',
  '--no-check-certificate', '--no-config', '--no-cookies', '--no-dns-cache', '--no-glob', '--no-hsts',
  '--no-http-keep-alive', '--no-if-modified-since', '--no-iri', '--no-netrc', '--no-parent', '--no-passive-ftp', '--no-proxy', '--no-verbose',
  '--no-remove-listing', '--no-use-server-timestamps', '--no-warc-compression', '--no-warc-digests', '--no-warc-keep-log', '--page-requisites',
  '--preserve-permissions', '--protocol-directories', '--quiet', '--random-wait', '--recursive', '--relative',
  '--retr-symlinks', '--retry-connrefused', '--retry-on-host-error', '--save-headers', '--server-response', '--show-progress',
  '--span-hosts', '--spider', '--strict-comments', '--timestamping', '--trust-server-names', '--unlink',
  '--verbose', '--version', '--warc-cdx', '--xattr',
]);

/**
 * The options of a download command with the value each takes. A short cluster ends at its first value letter, which takes the rest of the
 * cluster or the next word; a long option takes its value after `=`, or in the next word when it is in valueLongs.
 * @returns {{ name: string, value?: string }[]}
 */
function downloadOptions(args, valueLetters, valueLongs) {
  const options = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) options.push({ name: arg.slice(0, eq), value: arg.slice(eq + 1) });
      else if (valueLongs.has(arg)) options.push({ name: arg, value: args[++i] });
      else options.push({ name: arg });
    } else if (arg.startsWith('-')) {
      for (let k = 1; k < arg.length; k++) {
        if (!valueLetters.has(arg[k])) {
          options.push({ name: arg[k] });
          continue;
        }
        options.push({ name: arg[k], value: k + 1 < arg.length ? arg.slice(k + 1) : args[++i] });
        break;
      }
    }
  }
  return options;
}

/** Whether a curl run writes a file: by remote name, or through an option that names one whose file is not `-` (stdout). */
function curlWrites(args) {
  return downloadOptions(args, CURL_VALUE_LETTERS, CURL_VALUE_LONGS).some(({ name, value }) => CURL_REMOTE_NAME_OPTIONS.has(name) || (CURL_FILE_OPTIONS.has(name) && value !== '-'));
}

/**
 * Whether a wget run writes a file: a log, cookie file or WARC archive does, unless it names `-` or `/dev/null`. Otherwise it saves one unless it only checks the URL
 * (`--spider`) or its last output document is stdout (`-O-`, `-qO-`, `-O -`, `--output-document=-`).
 */
function wgetWrites(args) {
  // A long option this guard does not know may take the next word as its value, so a word that starts with `-` after it can be that value
  // (`--user -O- url`): the command may then save a file, so it is judged as a write.
  if (args.some((arg, i) => /^--[^=]+$/.test(arg) && !WGET_FLAG_LONGS.has(arg) && !WGET_VALUE_LONGS.has(arg) && (args[i + 1] ?? '').startsWith('-'))) return true;
  const options = downloadOptions(args, WGET_VALUE_LETTERS, WGET_VALUE_LONGS);
  if (options.some(({ name, value }) => WGET_LOG_OPTIONS.has(name) && value !== '-' && value !== '/dev/null')) return true;
  if (options.some(({ name }) => name === '--spider')) return false;
  const document = options.filter(({ name }) => name === 'O' || name === '--output-document').at(-1);
  return document === undefined || document.value !== '-';
}

/** Whether a download writes a file: wget (see wgetWrites), or curl (see curlWrites). */
function downloadWrites(c) {
  if (c.verb === 'wget') return wgetWrites(c.args);
  return c.verb === 'curl' && curlWrites(c.args);
}

/** The operands of a curl or wget command's options, as the option parser reads them: `-sD<file>` has the operand `<file>`. */
function downloadOptionValues(c) {
  const options = c.verb === 'wget' ? downloadOptions(c.args, WGET_VALUE_LETTERS, WGET_VALUE_LONGS) : downloadOptions(c.args, CURL_VALUE_LETTERS, CURL_VALUE_LONGS);
  return options.flatMap(({ value }) => (value === undefined ? [] : [value]));
}

/** Whether an argument names the .omc directory or a path below it, which holds the rules file and the journal. */
function namesOmcPath(arg) {
  return /(^|[\\/])\.omc([\\/]|$)/i.test(arg) || basename(arg) === EFFECT_ACCEPT_RULES_FILE;
}

/**
 * Whether a git command restores paths of the work tree: `restore` that reaches the work tree (`--staged` alone only touches the index), or
 * `checkout` given paths after `--` or naming .omc, its state or its rules file (a branch switch writes none).
 */
function gitRestores(c) {
  if (c.verb !== 'git') return false;
  const sub = gitSubcommand(c);
  if (sub === 'restore') return c.args.some((arg) => gitOptionIs(arg, '--worktree', 'W', 's')) || !c.args.some((arg) => gitOptionIs(arg, '--staged', 'S', 's'));
  return sub === 'checkout' && (c.args.includes('--') || c.args.slice(gitSubcommandIndex(c) + 1).some(namesOmcPath));
}

/**
 * Whether a git option is the long option `longName`, or an unambiguous prefix of it as git reads it (at least three characters), or a
 * short cluster that holds `letter` before any of `valueLetters` (`-qW` holds W; `-sS` does not, since -s takes S as its value).
 */
function gitOptionIs(arg, longName, letter, valueLetters = '') {
  if (arg.startsWith('--')) {
    const name = arg.split('=')[0];
    return name.length >= 3 && longName.startsWith(name);
  }
  if (!/^-[^-]/.test(arg)) return false;
  // git reads a short cluster from the left: a letter that takes a value ends the flags, so a letter inside that value is not a flag
  for (const c of arg.slice(1)) {
    if (c === letter) return true;
    if (valueLetters.includes(c)) return false;
  }
  return false;
}

/** Whether a git option reads its pathspecs from a file (`--pathspec-from-file`, or a prefix of it), so the guard cannot read them. */
function readsPathspecFile(arg) {
  const name = arg.split('=')[0];
  return arg.startsWith('--') && name.length >= 3 && '--pathspec-from-file'.startsWith(name);
}

/** The pathspecs of a git command: its words after the subcommand, without options and the `--` separator. */
function gitPathspecs(c) {
  return c.args.slice(gitSubcommandIndex(c) + 1).filter((arg) => arg !== '--' && !arg.startsWith('-'));
}

/** Whether a command writes a file: a write verb, a download that saves a file, a git restore, or a redirection to a file. */
function isWrite(c) {
  return WRITE_VERBS.has(c.verb) || downloadWrites(c) || gitRestores(c) || c.targets.some(isFileRedirection);
}

/** A redirection that writes a file (`>`, `>>`, `>|`, `&>`). A redirection to a descriptor (`>&1`, `2>&1`, `>&-`) or to /dev/null writes none. */
function isFileRedirection(target) {
  if (!target.op.includes('>')) return false;
  if (target.op === '>&' && /^(\d+|-)$/.test(target.value)) return false;
  return target.value !== '/dev/null';
}

/**
 * Whether a command removes, moves or renames a path: a removal verb, or `xargs` or `find` given one as an argument, or as a word of the
 * script that a shell `-c` runs there (`find . -exec sh -c 'rm -f {}' \;`). Any other argument is one word: `git rm` is text.
 */
function isRemoval(c) {
  if (REMOVAL_VERBS.has(c.verb)) return true;
  return (c.verb === 'xargs' || c.verb === 'find') && c.args.some((arg, i) => REMOVAL_VERBS.has(commandName(arg)) || (SHELL_C_OPTION.test(c.args[i - 1] ?? '') && arg.split(/\s+/).some((word) => REMOVAL_VERBS.has(commandName(word)))));
}

/** The index of the subcommand of a git command: its first word that is not an option or the value of `-C` or `-c`; -1 when none. */
function gitSubcommandIndex(c) {
  for (let i = 0; i < c.args.length; i++) {
    if (c.args[i] === '-C' || c.args[i] === '-c') i += 1;
    else if (!c.args[i].startsWith('-')) return i;
  }
  return -1;
}

/** The subcommand of a git command: see gitSubcommandIndex. */
function gitSubcommand(c) {
  const at = gitSubcommandIndex(c);
  return at < 0 ? undefined : c.args[at];
}

/**
 * The directories a shell text runs in, in order: the base directory, then the directory of each cd, pushd, Set-Location and git -C
 * target, resolved against the directory that is current at that point. `unknown` is set when a removal, a move or a write to an `.omc`
 * or journal path names a value the guard cannot read. A cd or git -C target it cannot read sets `unknown` only when the same text also
 * removes, moves, cleans or writes under `.omc` or the journal: only then can the directory change reach effect state.
 * @returns {{ dirs: string[], unknown: boolean }}
 */
function shellScope(command, commands, baseDir) {
  const start = resolve(baseDir);
  const dirs = [start];
  let cwd = start;
  let cdUnreadable = false;
  let textRemoves = false;
  let textWrites = false;
  let unknown = false;
  for (const c of commands) {
    if (CD_VERBS.has(c.verb)) {
      const arg = c.args.find((word) => word === '-' || !word.startsWith('-')) ?? '~';
      const next = arg === '-' ? undefined : readWord(arg, cwd);
      if (next === undefined) {
        cdUnreadable = true;
      } else {
        cwd = resolve(cwd, next);
        dirs.push(cwd);
      }
    } else if (c.verb === 'git') {
      const at = c.args.indexOf('-C');
      if (at >= 0 && at + 1 < c.args.length) {
        const next = readWord(c.args[at + 1], cwd);
        if (next === undefined) cdUnreadable = true;
        else dirs.push(resolve(cwd, next));
      }
    }
    const removes = isRemoval(c);
    const writes = isWrite(c);
    textRemoves = textRemoves || removes || (c.verb === 'git' && gitSubcommand(c) === 'clean');
    textWrites = textWrites || writes;
    if (removes && c.values.some((value) => readWord(value, cwd) === undefined)) unknown = true;
    if (writes && c.values.some((value) => readWord(value, cwd) === undefined && STATE_TEXT.test(value))) unknown = true;
  }
  const touchesState = textRemoves || (textWrites && STATE_TEXT.test(command));
  return { dirs, unknown: unknown || (cdUnreadable && touchesState) };
}

/**
 * The absolute paths a shell text names: the words of its commands and the path-like tokens of the whole text (a quoted script, a
 * here-document body or a `bash -lc` string is read as text), each resolved against every directory the text runs in, with $HOME,
 * $PWD and ~ read. An operand prefix (`of=`, `--option=`, `-Name:`) is removed. A PowerShell path reads each `\` as `/`. A value the
 * guard cannot read is resolved as written, so a literal journal path with a variable file name still names the journal.
 */
function shellCandidates(command, commands, dirs, powershell) {
  // The operand of each curl or wget option is read as its parser reads it, so a glued operand (`-o.omc/x`, `-sD<file>`, `-P<dir>`) names its file.
  const values = [...commands.flatMap((c) => (DOWNLOAD_VERBS.has(c.verb) ? [...c.values, ...downloadOptionValues(c)] : c.values)), ...shellTokens(command)];
  const paths = [];
  for (const value of values) {
    const text = powershell ? value.replace(/\\/g, '/') : value;
    const token = text.replace(OPERAND_PREFIX, '').replace(/\/\*+$/, '').replace(/\/+$/, '');
    if (token === '') continue;
    for (const dir of dirs) {
      paths.push(resolve(dir, readWord(token, dir) ?? token));
    }
  }
  return paths;
}

/**
 * Whether a pathspec of git clean names a state root or a directory above one, or is a magic pathspec such as `:/`: git then cleans the
 * whole tree that holds the state. The pathspec is read from each directory the call runs in.
 */
function coversState(pathspec, dirs, stateRoots) {
  if (pathspec.startsWith(':')) return true;
  return dirs.some((dir) => {
    const path = canonicalPath(resolve(dir, pathspec)) ?? resolve(dir, pathspec);
    return stateRoots.some((state) => {
      const root = canonicalPath(state) ?? resolve(state);
      return path === root || isWithin(path, root);
    });
  });
}

/**
 * `git clean` with force and directories or ignored files, aimed at the whole working tree rather than a named path. A pathspec that
 * covers the state (see coversState) counts as the whole tree. It reads a parsed simple command, so a wrapper (`sudo`, `env`, `command`),
 * a `cd` before it or a `bash -c` script does not hide it.
 */
function isDirectoryWideCleanup(c, dirs, stateRoots) {
  const sub = gitSubcommandIndex(c);
  if (c.verb !== 'git' || sub < 0 || c.args[sub] !== 'clean') return false;
  let force = false;
  let directories = false;
  let ignored = false;
  let namedPath = false;
  let optionsEnded = false;
  for (let i = sub + 1; i < c.args.length; i++) {
    const arg = c.args[i];
    if (!optionsEnded && arg === '--') {
      optionsEnded = true;
    } else if (!optionsEnded && arg.startsWith('--')) {
      // `--exclude <pattern>` takes the next word; `--exclude=<pattern>` carries its value, which is read as no flag.
      if (arg === '--exclude') i += 1;
      else if (!arg.startsWith('--exclude=')) {
        if (arg.includes('f') || arg === '--force') force = true;
        if (arg.includes('d')) directories = true;
        if (arg.includes('x')) ignored = true;
      }
    } else if (!optionsEnded && arg.startsWith('-')) {
      // In a short cluster, `e` takes the rest of the cluster as its pattern, or the next word when it ends the cluster.
      const e = arg.indexOf('e');
      const flags = e < 0 ? arg : arg.slice(0, e);
      if (flags.includes('f')) force = true;
      if (flags.includes('d')) directories = true;
      if (flags.includes('x')) ignored = true;
      if (e >= 0 && e === arg.length - 1) i += 1;
    } else {
      const path = arg.replace(/\/+$/, '');
      if (path !== '' && path !== '.' && !coversState(arg, dirs, stateRoots)) namedPath = true;
    }
  }
  return force && (directories || ignored) && !namedPath;
}

/** The redirections that write no file: a descriptor, /dev/null and, in PowerShell, $null (any case). The arrows of the journal text test. */
const DESCRIPTOR_REDIRECTION = /\d*>&\s*(?:\d+|-)(?=["']*(?:[\s;&|()<>`]|$))/g;
const DEVNULL_REDIRECTION = /(?:&|\d)?>>?\s*\/dev\/null(?![\w./\\-])/g;
const POWERSHELL_NULL_REDIRECTION = /(?:&|\d)?>>?\s*\$null(?![\w./\\-])/gi;
const ARROW = /[-=]>/g;
/** The endings of the journal and rules names: `<hash>.json`, `<hash>.json.lock`, `<hash>.json.accept.lock` and `effect-accept.json`. */
const JOURNAL_NAME_ENDINGS = ['.json', '.lock'];

/** Whether a path names a .omc, its state or its journal through a glob or a brace above the .omc, which may be the project's own. */
function namesGlobbedOmc(path) {
  let omc = path;
  if (basename(omc) === 'effects' && basename(dirname(omc)) === 'state') omc = dirname(dirname(omc));
  else if (basename(omc) === 'state') omc = dirname(omc);
  return basename(omc).toLowerCase() === '.omc' && /[*?[{]/.test(dirname(omc));
}

/** A plain word of an ordinary shape: letters, digits and `._/+@%=-`, with `*` and `?` only in a name pattern, optionally in one pair of quotes. */
function plainWord(word, wildcards = false) {
  const match = /^(["']?)([\w.\/+@%=*?-]+)\1$/.exec(word);
  if (match === null || (!wildcards && /[*?]/.test(match[2]))) return undefined;
  return match[2];
}

/** Whether a `-name` pattern can name a journal record, a lock or the rules file: its literal tail after the last wildcard must not end like one. */
function patternCanNameJournal(pattern) {
  const tail = pattern.slice(Math.max(pattern.lastIndexOf('*'), pattern.lastIndexOf('?')) + 1);
  return tail === '' || JOURNAL_NAME_ENDINGS.some((end) => tail.endsWith(end) || end.endsWith(tail));
}

/** Whether a name matches a `-name` pattern whose only wildcards are `*` and `?`. */
function globMatches(pattern, name) {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${source}$`).test(name);
}

/** The file names the rules file can have in a state root: its own name, and the name of the file its link points at. */
function ruleNames(stateRoots) {
  return stateRoots.flatMap((root) => {
    const link = join(root, EFFECT_ACCEPT_RULES_FILE);
    return [EFFECT_ACCEPT_RULES_FILE, basename(canonicalPath(link) ?? link)];
  });
}

/**
 * Whether a whole Bash command is the find shape (a): `find <root> -type f -name <pattern> -delete`, or the same with `-exec rm [-f] {} +`
 * or `-exec rm [-f] {} \;`. The root is one literal path that is not an option and has no `..` part; the pattern must not name a journal
 * record, a lock, or the rules file or the file it links to. Every other command, a `cd` or a `git -C` included, is judged by the raw checks.
 */
function isOrdinaryShape(command, stateRoots) {
  if (/[\n\r|()<>$`&\\;]/.test(command.trim().replace(/\\;/g, ''))) return false;
  const words = command.trim().split(/\s+/);
  if (words[0] !== 'find') return false;
  const root = plainWord(words[1] ?? '');
  if (root === undefined || root.startsWith('-') || root.split('/').includes('..')) return false;
  if (words[2] !== '-type' || plainWord(words[3] ?? '') !== 'f' || words[4] !== '-name') return false;
  const pattern = plainWord(words[5] ?? '', true);
  if (pattern === undefined || patternCanNameJournal(pattern) || ruleNames(stateRoots).some((name) => globMatches(pattern, name))) return false;
  const action = words.slice(6).join(' ');
  return action === '-delete' || /^-exec rm( -f)? \{\} (\+|\\;)$/.test(action);
}

/**
 * The denial for a removal or a move that takes away a directory holding the effect journal of a root, or the file its rules file links
 * to: the root, its .omc or its state. Each removed operand is read from every directory the call runs in (see shellScope). Refused only
 * while the root holds effect state.
 * @returns {string | undefined}
 */
function journalRemovalReason(toolName, root, shellCommands, shellDirs) {
  if (!hasEffectState(root)) return undefined;
  const journal = join(root, 'state', 'effects');
  const held = [resolve(journal), canonicalPath(journal), canonicalPath(join(root, EFFECT_ACCEPT_RULES_FILE))].filter((path) => path !== undefined);
  const removed = shellCommands.flatMap(removedOperands);
  const holds = (value, dir) => {
    const operand = resolve(dir, readWord(value, dir) ?? value);
    return held.some((path) => path === operand || isWithin(operand, path));
  };
  if (!removed.some((value) => shellDirs.some((dir) => holds(value, dir)))) return undefined;
  return `[EFFECT GUARD] this ${toolName} call removes or moves a directory that holds the effect journal under ${journal} or the file the rules file links to. Only effect_commit writes the journal; remove only paths that do not contain it.`;
}

/** A plain `git commit`: no option before `commit`, and no `-c` that could name a program. */
function isPlainGitCommit(c) {
  return c.verb === 'git' && c.args[0] === 'commit' && !c.args.some((arg) => arg.startsWith('-c'));
}

/**
 * Whether the arrows of a Bash text are text, not a redirection. They are only when every simple command is a plain `grep` or a plain
 * `git commit`, with no wrapper, reserved word or assignment before it, and the text has no `$`, no backquote, no `<(` or `>(` (substitutions
 * and expansions the shell reads later), no here-document and no tokenizer error. Then a `->` or `=>` the parser does not read as a redirection
 * is inside a quoted word. A PowerShell text never has text arrows: its quotes do not follow the bash tokenizer that reads the command.
 */
function arrowsAreText(command, commands) {
  if (commands.length === 0 || /[$`]|[<>]\(/.test(command)) return false;
  const { tokens, errors } = tokenizeBash(command);
  if (errors.length > 0) return false;
  if (tokens.some((token) => token.type === 'redir' && HEREDOC_OPERATORS.has(token.value))) return false;
  return commands.every((c) => c.plain && (c.verb === 'grep' || isPlainGitCommit(c)));
}

/** The commands that only read files. A descriptor or /dev/null redirection beside them writes nothing (`cd` only changes the directory). */
const READ_VERBS = new Set(['cat', 'grep', 'ls', 'jq', 'get-content', 'cd', 'pushd', 'set-location']);

/**
 * The read verb a simple command runs: its name, or the same name in a system bin directory (`/bin/cat`, `/usr/bin/grep`). A word in any
 * other directory can be any program (`./ls`), so it names no read verb.
 */
function readVerbOf(c) {
  const system = /^\/(?:usr\/)?bin\/([^\\/]+)$/.exec(c.word);
  if (system) return commandName(system[1]);
  return /[\\/]/.test(c.word) ? undefined : c.verb;
}

/**
 * Whether every simple command of a shell text only reads, or is a plain `git commit`, with no wrapper before it. Only then are its descriptor
 * and null redirections taken out of the journal text. Any other command may write the file it names (`curl -s -o J URL 2>&1`,
 * `echo {} >/dev/null J`), so its redirections stay in the text and count as a write.
 */
function readsOnly(commands) {
  return commands.length > 0 && commands.every((c) => c.plain && (READ_VERBS.has(readVerbOf(c)) || isPlainGitCommit(c)));
}

/** The kinds of closed quoted parts: a `(` inside one is text, not a subshell or a glob group. */
const QUOTED_PART_KINDS = new Set(['single', 'double', 'ansi']);

/**
 * The Bash text with its closed quoted words blanked to spaces, so only the `(` outside quotes remain. An unclosed quote is kept: its text
 * stays, and a `(` after it still counts.
 */
function unquotedText(command) {
  const { tokens } = tokenizeBash(command);
  const quoted = tokens
    .filter((token) => token.type === 'word')
    .flatMap((token) => token.parts.filter((part) => QUOTED_PART_KINDS.has(part.kind) && part.closed !== false));
  let text = '';
  let at = 0;
  for (const part of quoted) {
    text += command.slice(at, part.start) + ' '.repeat(part.end - part.start);
    at = part.end;
  }
  return text + command.slice(at);
}

/**
 * Whether a Bash text only reads: every simple command is a plain READ_VERBS command (no git commit), and nothing can write a file, so the
 * text has no `>` beyond the descriptor and /dev/null forms. A text with a `$`, backquote or `<`, or with a `(` outside quotes, is no read: a
 * substitution, a zsh glob or a here-document can run a command that the parser does not see. The automatic checkpoint takes no point for a
 * read, so a doubtful text costs one point and not the work.
 */
export function bashOnlyReads(command) {
  if (typeof command !== 'string' || /[$`<]/.test(command) || unquotedText(command).includes('(')) return false;
  // In `>&1" x"` the quoted text is part of a file name.
  if (/>&\s*(?:\d+|-)["']/.test(command)) return false;
  if (command.replace(DESCRIPTOR_REDIRECTION, ' ').replace(DEVNULL_REDIRECTION, ' ').includes('>')) return false;
  const commands = commandsOf(command, false);
  return commands.length > 0 && commands.every((c) => c.plain && READ_VERBS.has(readVerbOf(c)));
}

/**
 * The text the journal test reads: on a call that only reads, the redirections that write no file are taken out, and so are the arrows when
 * they are text. Every other `>` stays, so a redirection inside a script, a here-document or a substitution still counts.
 */
function journalText(command, powershell, commands) {
  let text = command;
  if (readsOnly(commands)) {
    text = text.replace(DESCRIPTOR_REDIRECTION, ' ').replace(DEVNULL_REDIRECTION, ' ');
    if (powershell) text = text.replace(POWERSHELL_NULL_REDIRECTION, ' ');
  }
  return !powershell && arrowsAreText(command, commands) ? text.replace(ARROW, ' ') : text;
}

/** The `.omc` directory, its state directory and the journal directory of an effects directory: the paths a write must not name. */
function journalRoots(effectsDir) {
  const effects = resolve(effectsDir);
  const stateDir = dirname(effects);
  return new Set([resolve(dirname(stateDir)), stateDir, effects]);
}

/**
 * Whether a destructive command names a record or permission below the journal directory, among the absolute `paths` it names. While
 * effect state exists (`enabled`), it also names a journal root (see journalRoots): removing those removes the journal. A journal of a
 * root that is not the hook's own (`always` false) is refused only while it has state. Without state, a write that names the hook's own
 * roots is refused by journalWriteReason.
 */
function mentionsJournal(paths, effectsDir, enabled, always) {
  const effects = resolve(effectsDir);
  const roots = journalRoots(effectsDir);
  return paths.some((target) => (enabled && roots.has(target)) || (isWithin(effects, target) && (always || enabled)));
}

/**
 * Whether a simple command may run in a call that names a journal root while no effect state exists. It may read or remove, and it may
 * move a path out of a root; its redirections and the destination of a move must not name a root or lie below the journal. Any command
 * that writes a file (a write verb, a download that saves a file, a git restore, or find or xargs given one or a move) is refused. A path is read from each directory the call
 * runs in; a path that cannot be read is refused when its text names the state (`STATE_TEXT`).
 */
function leavesJournalRootsAlone(c, dirs, effectsDir) {
  const roots = journalRoots(effectsDir);
  const effects = resolve(effectsDir);
  const movesOrWrites = (word) => WRITE_VERBS.has(commandName(word)) || MOVE_VERBS.has(commandName(word));
  if (WRITE_VERBS.has(c.verb) || downloadWrites(c) || ((c.verb === 'find' || c.verb === 'xargs') && c.args.some(movesOrWrites))) return false;
  // Only the destination of a move is checked: a source that is a journal root leaves it, which is what this allows.
  const destination = MOVE_VERBS.has(c.verb) ? moveOperands(c.args).destination : undefined;
  const moved = destination === undefined ? [] : [destination];
  const written = c.targets.filter(isFileRedirection).map((target) => target.value);
  const movedOrWritten = [...moved, ...written].every((value) =>
    dirs.every((dir) => {
      const text = readWord(value, dir);
      if (text === undefined) return !STATE_TEXT.test(value);
      const target = resolve(dir, text);
      return !roots.has(target) && !isWithin(effects, target);
    }),
  );
  // A git restore that may reach a journal root, a record or a directory that holds one is not clear (restoreMayReachJournal).
  const restoresClear = !restoreMayReachJournal(c, dirs, effectsDir);
  return movedOrWritten && restoresClear;
}

/**
 * Whether a git command may restore or check out a file that holds a journal root or record: a `git restore` or `git checkout` whose
 * pathspec names a root, a record below the journal, or a directory that holds a root (`git restore .`); a magic pathspec (`:/`) or a
 * pathspec file, which reach the roots whatever they name; or a pathspec that cannot be read while it names the state. A `git restore
 * --staged` without `--worktree` writes only the index, so it is not one. The pathspecs of a `git checkout` are read by checkoutPathspecs.
 */
function restoreMayReachJournal(c, dirs, effectsDir) {
  const subcommand = c.verb === 'git' ? c.args[gitSubcommandIndex(c)] : undefined;
  if (subcommand !== 'checkout' && !gitRestores(c)) return false;
  if (c.args.some(readsPathspecFile)) return true;
  const roots = journalRoots(effectsDir);
  const effects = resolve(effectsDir);
  const pathspecs = subcommand === 'checkout' ? checkoutPathspecs(c, dirs, effectsDir) : gitPathspecs(c);
  return pathspecs.some((value) => value.startsWith(':') || dirs.some((dir) => {
    const text = readWord(value, dir);
    if (text === undefined) return STATE_TEXT.test(value) || hasGlobOutsideBraces(value);
    if (GLOB_CHARS.test(text)) return globMayReachJournal(text, dir, roots, effects);
    return pathHitsJournal(resolve(dir, text), roots, effects);
  }));
}

/** Whether a path is a journal root, a record below the journal, or a directory that holds a root or lies in the journal. */
function pathHitsJournal(target, roots, effects) {
  return roots.has(target) || isWithin(effects, target) || [...roots].some((root) => isWithin(target, root));
}

/**
 * Whether a pathspec with a glob (`*`, `?`, `[`) may reach the journal. Git expands the glob in the directory that holds the pathspec's
 * stable prefix, so the pathspec is clear only when that directory is clear and no `..` segment leaves it. A last segment with a literal
 * extension that no journal file has (`*.ts`) names no journal file, whatever the glob before the dot, so it is clear.
 */
function globMayReachJournal(text, dir, roots, effects) {
  if (text.split(/[\\/]/).includes('..')) return true;
  const extension = /\.([a-z0-9]+)$/i.exec(text.split(/[\\/]/).pop())?.[1].toLowerCase();
  if (extension !== undefined && !JOURNAL_EXTENSIONS.has(extension)) return false;
  const stable = text.slice(0, text.search(GLOB_CHARS));
  return pathHitsJournal(resolve(dir, stable.replace(/[^\\/]*$/, '')), roots, effects);
}

const GLOB_CHARS = /[*?[]/;
/** The extensions of the journal's files: a record is `<sha256>.json` and its lock is that name with `.lock`. */
const JOURNAL_EXTENSIONS = new Set(['json', 'lock']);

/** A simple `${NAME}` or `${NAME[index]}` part, matched at the position after its `${`. */
const SIMPLE_PART = /[A-Za-z_]\w*(?:\[[\w@*]+\])?\}/y;

/**
 * Whether a word that holds an expansion has a glob character outside its simple `${NAME}` and `${NAME[index]}` parts. The value of such a
 * part names a variable, so its characters are not the word's. Any other `${...}` (`${X:-*}`, `${X-*.json}`, a nested `${A:-${B:-*}}`) is
 * scanned as ordinary text, so a glob in it counts. An unclosed `${` leaves the rest of the word to the check. The scan is linear in the
 * length of the word. A `$(...)` is not skipped: the shell runs it and globs its output, so its glob counts.
 */
function hasGlobOutsideBraces(value) {
  let from = 0;
  for (;;) {
    const open = value.indexOf('${', from);
    if (open === -1) return GLOB_CHARS.test(value.slice(from));
    if (GLOB_CHARS.test(value.slice(from, open))) return true;
    SIMPLE_PART.lastIndex = open + 2;
    from = SIMPLE_PART.test(value) ? SIMPLE_PART.lastIndex : open + 2;
  }
}

/**
 * The pathspecs of a `git checkout`. The words after `--` are paths. Otherwise `-b`, `-B` and `--orphan` take a new branch name, and the
 * first positional word is a revision (`HEAD`, `main`) unless it is a path (isCheckoutPath); every later positional word is a path.
 */
function checkoutPathspecs(c, dirs, effectsDir) {
  const rest = c.args.slice(gitSubcommandIndex(c) + 1);
  const dashes = rest.indexOf('--');
  if (dashes !== -1) return rest.slice(dashes + 1);
  const branch = rest.findIndex((arg) => arg === '-b' || arg === '-B' || arg === '--orphan');
  const named = branch === -1 ? rest : rest.filter((_, k) => k !== branch && k !== branch + 1);
  const words = named.filter((arg) => !arg.startsWith('-'));
  if (words.length === 0) return [];
  return isCheckoutPath(words[0], dirs, effectsDir) ? words : words.slice(1);
}

/**
 * Whether the first positional word of a checkout is a path rather than a revision: `.`, a magic `:` pathspec, a glob (no branch name has one), or a word that names an
 * existing path, a journal directory or record, or a directory that holds a journal root.
 */
function isCheckoutPath(word, dirs, effectsDir) {
  if (word === '.' || word.startsWith(':') || GLOB_CHARS.test(word)) return true;
  const effects = resolve(effectsDir);
  const roots = journalRoots(effectsDir);
  return dirs.some((dir) => {
    const text = readWord(word, dir);
    if (text === undefined) return STATE_TEXT.test(word);
    const target = resolve(dir, text);
    return existsSync(target) || isWithin(effects, target) || [...roots].some((root) => target === root || isWithin(target, root));
  });
}

/**
 * The operands of a move: its sources and its destination. The destination is the value of -t, --target-directory or PowerShell's
 * -Destination when one is given; otherwise it is the last operand.
 */
function moveOperands(args) {
  const sources = [];
  let destination;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-t' || arg === '--target-directory' || /^-destination$/i.test(arg)) destination = args[++i];
    else if (arg.startsWith('--target-directory=')) destination = arg.slice('--target-directory='.length);
    else if (!arg.startsWith('-')) sources.push(arg);
  }
  if (destination === undefined) destination = sources.pop();
  return { sources, destination };
}

/**
 * The operands a removal or a move takes away from their place: every operand of a removal (a find that deletes names its search roots),
 * and the sources of a move, not its destination. Words that are empty or options are not operands.
 */
function removedOperands(c) {
  const moves = MOVE_VERBS.has(c.verb);
  if (!moves && !isRemoval(c) && !(c.verb === 'find' && c.args.includes('-delete'))) return [];
  const operands = moves ? moveOperands(c.args).sources : c.args;
  // A find without a root searches the working directory.
  const implicit = c.verb === 'find' && (c.args[0] ?? '-').startsWith('-') ? ['.'] : [];
  return [...implicit, ...operands].filter((arg) => arg !== '' && !arg.startsWith('-'));
}

/** Whether a call can rewrite a path; a dry-run preview cannot. */
function isMutating(toolName, input) {
  if (WRITE_TOOLS.has(toolName)) return true;
  if (input.dryRun === true || !MUTATING_TOOL.test(toolName)) return false;
  if (toolName.startsWith('mcp__')) {
    // An MCP name such as mcp__calendar__create is not a file write unless it names a path or asks for a dry run.
    return ['file_path', 'notebook_path', 'path', 'target', 'file'].some((field) => typeof input[field] === 'string') || typeof input.dryRun === 'boolean';
  }
  return true;
}

/** Whether the tool can rewrite JSON: ast_grep_replace is limited to its language; other file tools are not. */
function affectsJson(toolName, input) {
  return toolName !== 'ast_grep_replace' || input.language === 'json';
}

/** The paths a mutating call can rewrite, or [] for a read-only tool. No path means the tool's working-directory default. */
function mutationTargets(toolName, input, baseDir) {
  if (!isMutating(toolName, input)) return [];
  const fields = ['file_path', 'notebook_path', 'path', 'target', 'file'].filter((field) => typeof input[field] === 'string');
  if (fields.length > 0) return fields.map((field) => input[field]);
  // Only a recursive file tool (ast_grep_replace, or one that declares dryRun) defaults to the working directory.
  // TaskCreate or TodoWrite also match a mutating verb but never touch project files.
  if (toolName === 'ast_grep_replace' || typeof input.dryRun === 'boolean') return [baseDir];
  return [];
}

/** Whether an `.omc` root holds effect state: a rules file, or a journal directory. */
function hasEffectState(omcRoot) {
  return existsSync(join(omcRoot, EFFECT_ACCEPT_RULES_FILE)) || existsSync(join(omcRoot, 'state', 'effects'));
}

/**
 * The `.omc` roots a call reaches: the state root of the hook and each `.omc` directory that a named path reaches. A named path reaches
 * an `.omc` only as the directory itself, as its state (or below it) or as its rules file. Any other path below `.omc`, such as a team
 * worker's worktree, does not: a call in such a worktree does not touch the state of the project that contains it.
 * @param {string} omcRoot
 * @param {string[]} paths the absolute paths the call names
 * @returns {string[]}
 */
function stateRootsOf(omcRoot, paths) {
  const roots = new Set([resolve(omcRoot)]);
  for (const path of paths) {
    for (let dir = path; ; dir = dirname(dir)) {
      if (basename(dir) === '.omc' && reachesState(dir, path)) roots.add(dir);
      if (dirname(dir) === dir) break;
    }
  }
  return [...roots];
}

/** Whether a path names the `.omc` at `omc` itself, its state, or its rules file. */
function reachesState(omc, path) {
  const rel = relative(omc, path).toLowerCase();
  return rel === '' || rel === EFFECT_ACCEPT_RULES_FILE || rel === 'state' || rel.startsWith(`state${sep}`);
}

/**
 * The denial for a write to the effect journal, where a forged terminal record would be replayed without the provider.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} effectsDir
 * @param {string} baseDir
 * @param {boolean} enabled whether effect state exists in the root; the directory and its ancestors are refused only then
 * @param {boolean} always whether the root is the hook's own: its journal is refused whether or not effect state exists
 * @param {string[] | undefined} shellPaths the absolute paths a shell command names; undefined for a file tool
 * @param {object[] | undefined} shellCommands the simple commands of a shell command; undefined for a file tool
 * @param {string[] | undefined} shellDirs the directories the shell call runs in; undefined for a file tool
 * @returns {string | undefined}
 */
function journalWriteReason(toolName, toolInput, effectsDir, baseDir, enabled, always, shellPaths, shellCommands, shellDirs) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const targets = mutationTargets(toolName, input, baseDir);
  if (targets.length > 0) {
    const effectsReal = canonicalPath(effectsDir) ?? effectsDir;
    for (const value of targets) {
      const target = canonicalPath(resolvedTarget(value, baseDir)) ?? resolvedTarget(value, baseDir);
      const atRoot = enabled && target === effectsReal && affectsJson(toolName, input);
      const ancestor = enabled && isDirectoryAncestor(target, effectsReal) && affectsJson(toolName, input);
      if ((isWithin(effectsReal, target) && (always || enabled)) || atRoot || ancestor) {
        return `[EFFECT GUARD] ${toolName} writes an effect journal record under ${effectsDir}. The journal is written only by effect_commit; a model-written receipt would be replayed without the provider.`;
      }
    }
    return undefined;
  }
  if (shellPaths !== undefined) {
    // The parser reads the redirections it sees; the text test reads the rest of the text, where a `>` in a script is a redirection too.
    const writes =
      shellCommands.some((c) => isRemoval(c) || isWrite(c)) ||
      hasWriteVerb(toolName, journalText(input.command, toolName === 'PowerShell', shellCommands));
    if (mentionsJournal(shellPaths, effectsDir, enabled, always) && writes) {
      return `[EFFECT GUARD] this ${toolName} call can replace or remove an effect journal record under ${effectsDir}. Only effect_commit writes the journal.`;
    }
    if (enabled && shellCommands.some((c) => restoreMayReachJournal(c, shellDirs, effectsDir))) {
      return `[EFFECT GUARD] this ${toolName} call restores paths that may hold an effect journal record under ${effectsDir}. Only effect_commit writes the journal.`;
    }
    const roots = journalRoots(effectsDir);
    if (always && !enabled && writes && shellPaths.some((path) => roots.has(path)) && (shellCommands.length === 0 || !shellCommands.every((c) => leavesJournalRootsAlone(c, shellDirs, effectsDir)))) {
      return `[EFFECT GUARD] this ${toolName} call writes into ${effectsDir} or the .omc that holds it, and no effect state exists. Without state only a removal, or a move out of those paths, passes, so a first journal record cannot be forged.`;
    }
  }
  return undefined;
}

/**
 * The denial for a write to the real target of a symlinked rules file. The basename check covers the link; this covers
 * the file it points at, which would otherwise let a model empty the policy through the target's own name.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} rulesPath
 * @param {string} baseDir
 * @returns {string | undefined}
 */
function policyTargetReason(toolName, toolInput, rulesPath, baseDir) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const rulesReal = canonicalPath(rulesPath) ?? resolve(rulesPath);
  const targetName = basename(rulesReal).toLowerCase();
  const targets = mutationTargets(toolName, input, baseDir);
  if (targets.length > 0) {
    for (const value of targets) {
      const target = canonicalPath(resolvedTarget(value, baseDir)) ?? resolvedTarget(value, baseDir);
      if (target === rulesReal || (isDirectoryAncestor(target, rulesReal) && affectsJson(toolName, input))) {
        return `[EFFECT GUARD] ${toolName} writes the target of ${EFFECT_ACCEPT_RULES_FILE}. The effect rules file is owner-managed: only the owner edits it.`;
      }
    }
    return undefined;
  }
  if (SHELL_TOOLS.has(toolName) && typeof input.command === 'string' && targetName !== EFFECT_ACCEPT_RULES_FILE) {
    if (input.command.toLowerCase().includes(targetName) && (hasWriteVerb(toolName, input.command) || commandsOf(input.command, toolName === 'PowerShell').some(isWrite))) {
      return `[EFFECT GUARD] this ${toolName} call can replace or remove the target of ${EFFECT_ACCEPT_RULES_FILE}. The effect rules file is owner-managed.`;
    }
  }
  return undefined;
}

/**
 * The denial for a call the rules file covers, or undefined when the call may run. A guarded call while the rules file
 * cannot be read is denied: a policy that cannot be read must not be mistaken for a policy that does not exist.
 * The guard is on while effect state exists: the rules file or the journal of the state root, or of a `.omc` directory that the
 * call names. A shell call names the paths of its words and of every token of its text, resolved against baseDir and against each cd, pushd, Set-Location and git -C
 * target of the same command. While the guard is on it also refuses a removal of the `.omc` directory or of its state, a whole-tree
 * cleanup, a removal, move or write through a value the guard cannot read, and a directory change through one on the same line as a
 * removal, a move, a git clean or a write under `.omc`. Without state it refuses none of these, so a
 * removal of an unrelated .omc or its state passes. A name of the rules file is refused in every case. A write that names the hook's own
 * .omc, its state or its journal directory is refused whether or not state exists, unless it only removes such a path or moves something
 * out of it (leavesJournalRootsAlone): a first record or rules file must not be forged.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} omcRoot the .omc root, where the rules file and state live
 * @param {string} baseDir the project directory that relative write paths resolve against
 * @returns {{ reason: string } | undefined}
 */
export function evaluateEffectGuard(toolName, toolInput, omcRoot, baseDir) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const rulesPath = join(omcRoot, EFFECT_ACCEPT_RULES_FILE);
  const powershell = toolName === 'PowerShell';
  const commands = SHELL_TOOLS.has(toolName) && typeof input.command === 'string' ? commandsOf(input.command, powershell) : undefined;
  const scope = commands === undefined ? undefined : shellScope(input.command, commands, baseDir);
  const shellPaths = scope === undefined ? undefined : shellCandidates(input.command, commands, scope.dirs, powershell);
  const paths = shellPaths ?? mutationTargets(toolName, input, baseDir).map((value) => resolvedTarget(value, baseDir));
  const stateRoots = stateRootsOf(omcRoot, paths);
  const enabled = stateRoots.some((root) => hasEffectState(root));
  // The find shape (a) of a Bash command: the only one that passes the removal check below while effect state exists.
  const ordinary = enabled && toolName === 'Bash' && commands !== undefined && isOrdinaryShape(input.command, stateRoots);
  const targetWrite = policyTargetReason(toolName, toolInput, rulesPath, baseDir);
  if (targetWrite) return { reason: targetWrite };
  // A name of the rules file is refused in every case. A removal of a .omc directory is refused only while a .omc that the call names
  // has effect state, so an unrelated one passes.
  const namedState = paths.some((path) => basename(path).toLowerCase() === '.omc' && hasEffectState(path));
  // A removal or a move whose operand is a glob or a brace that may name the project's .omc, its state or its journal is refused while
  // effect state exists: the glob is not read, so the policy-directory pattern cannot tell it from the project's own .omc.
  const globbedRemoval = enabled && commands !== undefined && commands.some((c) => removedOperands(c).some(namesGlobbedOmc));
  const rulesRefusal = isEffectRulesWrite(toolName, toolInput, namedState) || globbedRemoval
    ? `${toolName} writes ${EFFECT_ACCEPT_RULES_FILE} or its directory, or removes a glob that may name it. The effect rules file is owner-managed: ` +
      'only the owner edits it, so the model cannot remove the guard it applies.'
    : undefined;
  for (const root of stateRoots) {
    const journalWrite = journalWriteReason(
      toolName,
      toolInput,
      join(root, 'state', 'effects'),
      baseDir,
      hasEffectState(root),
      root === resolve(omcRoot),
      shellPaths,
      commands,
      scope?.dirs,
    );
    // A call the journal refuses and that also names the rules file gets one refusal with both reasons, so neither is lost.
    if (journalWrite) return { reason: rulesRefusal ? `${journalWrite} ${rulesRefusal}` : journalWrite };
  }
  // A removal of the journal's directory is judged after the unknown-value check, so an unreadable value is the reason reported.
  const journalRemoval = ordinary || commands === undefined ? undefined : stateRoots.map((root) => journalRemovalReason(toolName, root, commands, scope.dirs)).find(Boolean);
  if (rulesRefusal) return { reason: journalRemoval ? `${journalRemoval} ${rulesRefusal}` : `[EFFECT GUARD] ${rulesRefusal}` };
  if (scope?.unknown && enabled) {
    return {
      reason:
        `[EFFECT GUARD] this ${toolName} call removes, moves or writes files through a value the guard cannot read, ` +
        'while effect state exists. Run it with literal paths.',
    };
  }
  if (journalRemoval) return { reason: journalRemoval };
  if (enabled && commands?.some((c) => isDirectoryWideCleanup(c, scope.dirs, stateRoots))) {
    return {
      reason:
        `[EFFECT GUARD] this ${toolName} call cleans the whole working tree, which would remove ${EFFECT_ACCEPT_RULES_FILE} ` +
        'or the effect journal. Run it with an explicit path that does not contain owner-managed effect state.',
    };
  }
  if (!isGuardedToolName(toolName)) return undefined;
  const loaded = loadEffectAcceptRules(rulesPath);
  if (loaded.error) {
    return {
      reason:
        `[EFFECT GUARD] the effect rules file is invalid: ${loaded.error}. ` +
        `The ${toolName} call was not run; the owner must fix or remove ${EFFECT_ACCEPT_RULES_FILE}.`,
    };
  }
  const rule = findProtectedRule(loaded.rules, toolName, toolInput);
  if (!rule) return undefined;
  return {
    reason:
      `[EFFECT GUARD] this ${toolName} call performs the protected effect kind "${rule.effect_kind}". ` +
      'Do not run it directly: call effect_commit with effect_kind, a unique effect_id and args, so the provider ' +
      'checks its policy and the journal records the receipt. effect_commit needs OMC_EFFECT_ACCEPT=1.',
  };
}