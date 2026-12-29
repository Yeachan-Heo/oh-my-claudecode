// The pushes and merges of a PowerShell command, read for the delivery check (scripts/delivery-check-hook.mjs). The Bash reader
// (git-guardrails.mjs) reads Bash text only; this one reads the PowerShell tool text with the PowerShell tokenizer of
// shell-parse.mjs, the same one shell-checks.mjs uses.
//
// The sieve goes first and reads nothing: a text with no git or gh word passes, and so does a text with git or gh but no push
// (for gh: no merge) word. A name or subcommand of git or gh assembled from a variable or an expression is not passed by the sieve.
// A text the sieve lets through to the reader is read exactly: the right side of an assignment and the words after return or throw
// are commands; a $(...) inside "..." or @"..."@ is a command of its own; a call the reader cannot place is 'unread', with the reason,
// and the hook refuses it with that reason. A script run by its path (.\deploy.ps1) is not read, as the Bash guard does not read
// ./script.sh.

import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { tokenizePowerShell } from './shell-parse.mjs';

// The sieve, on the text of the call with its backticks and quotes removed. git and gh match as words, with .exe and after a path
// separator (C:\tools\git.exe is git); push and merge match as whole words.
const SIEVE_GIT = /(?<![\p{L}\p{N}_.-])git(?:\.exe)?(?![\p{L}\p{N}_-])/iu;
const SIEVE_GH = /(?<![\p{L}\p{N}_.-])gh(?:\.exe)?(?![\p{L}\p{N}_-])/iu;
const SIEVE_PUSH = /(?<![\p{L}\p{N}_-])push(?![\p{L}\p{N}_-])/iu;
const SIEVE_MERGE = /(?<![\p{L}\p{N}_-])merge(?![\p{L}\p{N}_-])/iu;
// send-pack pushes as push does; the reader cannot place it (git send-pack is not a known subcommand), so the text is read and refused.
const SIEVE_SEND_PACK = /(?<![\p{L}\p{N}_-])send-pack(?![\p{L}\p{N}_-])/iu;

// A .NET call that runs a process or a text as code: a static member of these types, or a method that starts or runs something.
// Only code is checked for these, so the same text inside a string is not a call.
const DOTNET_RUN = /\[\s*(?:[\p{L}\p{N}_.]*\.)?(?:Process|ProcessStartInfo|PowerShell|ScriptBlock|Assembly|Activator)\s*\]\s*::/iu;
const DOTNET_METHOD = /\.(?:Start|Invoke|InvokeScript|Run|Exec|Execute)\s*\(/i;
// Commands that run a text as code or start a process from one. Their text is not read: the call is unread when its arguments are
// not literal, name git or gh, or take a pipeline (see readWords).
const EVALUATORS = new Set([
  'invoke-expression', 'iex', 'invoke-command', 'icm', 'start-process', 'saps', 'start', 'start-job', 'sajb', 'cmd', 'bash', 'sh',
  'wsl', 'powershell', 'pwsh', 'sudo', 'runas', 'wt', 'wscript', 'cscript', 'mshta', 'rundll32',
]);
// Commands that define an alias. An alias of git or gh is a name the reader cannot follow, so every alias definition is unread.
const ALIAS_MAKERS = new Set(['set-alias', 'new-alias', 'sal', 'nal']);
// Location changes: the directory the later checks of the call run in. A change that is not a plain literal path loses the directory.
const LOCATION = new Set(['cd', 'chdir', 'sl', 'set-location', 'push-location', 'pushd']);
// The parameters of a location change that name a path: -Path and -LiteralPath, with the path as the next word.
const LOCATION_PATH = new Set(['-path', '-literalpath']);
// The aliases written without a space: cd.. goes up, cd\ goes to the root.
const LOCATION_ALIAS = new Map([['cd..', '..'], ['cd\\', '\\']]);
const LEAVE = new Set(['pop-location', 'popd']);
// Words that stand before a command and are followed by one: the command after them is read as a command.
const RETURN_WORDS = new Set(['return', 'throw']);
// Same subcommands as HEAD_MOVES in git-guardrails.mjs: they move HEAD before a push or merge in one call. symbolic-ref and fetch are in movesHeadOf.
const GIT_HEAD = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'pull', 'reset', 'checkout', 'switch', 'update-ref', 'fast-import']);
// git subcommands known not to push or merge. Any other subcommand may be an alias of push, so it is unread.
const GIT_KNOWN = new Set([
  'add', 'apply', 'archive', 'bisect', 'blame', 'branch', 'bundle', 'cat-file', 'check-ignore', 'clean', 'clone', 'config',
  'count-objects', 'describe', 'diff', 'diff-index', 'diff-tree', 'fetch', 'for-each-ref', 'format-patch', 'fsck', 'gc', 'grep',
  'hash-object', 'help', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'maintenance', 'merge-base', 'merge-tree', 'mv',
  'name-rev', 'notes', 'prune', 'range-diff', 'reflog', 'remote', 'repack', 'replace', 'rev-list', 'rev-parse', 'rm', 'shortlog',
  'show', 'show-ref', 'sparse-checkout', 'stash', 'status', 'submodule', 'symbolic-ref', 'tag', 'update-index', 'var',
  'verify-commit', 'verify-tag', 'version', 'whatchanged', 'worktree', 'write-tree', 'read-tree', 'restore',
]);
// gh top-level commands known not to push or merge; pr is read below. Any other top-level word may be an alias, so it is unread.
const GH_KNOWN = new Set([
  'api', 'attestation', 'auth', 'browse', 'cache', 'codespace', 'completion', 'config', 'extension', 'gist', 'help', 'issue',
  'label', 'org', 'project', 'release', 'repo', 'ruleset', 'run', 'search', 'secret', 'ssh-key', 'status', 'variable',
  'workflow', 'version',
]);
// gh flags that take the next word as their value.
const GH_VALUE_FLAGS = new Set(['-R', '--repo']);

const SEPARATORS = new Set([';', '|', '&']);
const OPENERS = new Set(['(', '{']);
const CLOSERS = new Set([')', '}']);
// The characters a literal word is made of: names, paths, options, a leading ~ and a drive colon.
const LITERAL_CHAR = /[\p{L}\p{N}_.\-:\\/~,]/u;
// An assignment operator at the start of a word: = and +=, -=, *=, /=, %=, ??=. The text after it is the first word of the right side.
const ASSIGN_OP = /^(?:\+|-|\*|\/|%|\?\?)?=/u;

function isLiteral(text) {
  return [...text].every((ch) => LITERAL_CHAR.test(ch));
}

// The name of a command or a path word, in lower case: the last path segment without .exe (C:\tools\git.exe is git).
function leafOf(text) {
  return text.toLowerCase().split(/[\\/]/).pop().replace(/\.exe$/, '');
}

// The sieve: true when the text may hold a push or a merge that the reader must read. A text with no git or gh word passes; a text with
// A word with a $, (, @, { or & in it is an expression, not text.
const EXPRESSION_CHAR = /[$(@{&]/;
// git flags that take the next word as their value: -C dir, -c key=value, and --git-dir, --work-tree when no = is given.
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree']);

// The index of the first word from at that is neither a flag nor a flag's value. A flag with an expression in it is not skipped: the
// flag is then the word that may name the command.
function skipFlags(words, at, valueFlags) {
  let i = at;
  while (i < words.length && words[i].startsWith('-') && !EXPRESSION_CHAR.test(words[i])) {
    i = valueFlags.has(words[i]) ? valueEnd(words, i + 1) : i + 1;
  }
  return i;
}

// The index after the value of a flag whose value starts at from: one word, or a group such as (Resolve-Path .) that runs to its
// closing parenthesis, which may span several words.
function valueEnd(words, from) {
  if (!words[from]?.startsWith('(')) return from + 1;
  let depth = 0;
  for (let i = from; i < words.length; i += 1) {
    for (const ch of words[i]) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
    }
    if (depth <= 0) return i + 1;
  }
  return words.length;
}

// Whether a git or gh call of flat has an expression where its program name or subcommand is: git's subcommand after its flags, or
// gh's top-level word and its subcommand, each after its flags. An expression in a flag's value or among the arguments is not one of them,
// so git -C $repo status and gh pr view $n name no push or merge and do not make the text unreadable.
function assembledName(flat, checkTime = () => {}) {
  for (const match of flat.matchAll(/(?<![\p{L}\p{N}_.-])(git|gh)(?:\.exe)?(?![\p{L}\p{N}_-])/giu)) {
    checkTime();
    const isGh = match[1].toLowerCase() === 'gh';
    const valueFlags = isGh ? GH_VALUE_FLAGS : GIT_VALUE_FLAGS;
    const words = flat.slice(match.index + match[0].length).split(/[;|\r\n]/)[0].split(/\s+/).filter(Boolean);
    let at = skipFlags(words, 0, valueFlags);
    if (isGh) {
      if (at < words.length && EXPRESSION_CHAR.test(words[at])) return true;
      at = skipFlags(words, at + 1, valueFlags);
    }
    if (at < words.length && EXPRESSION_CHAR.test(words[at])) return true;
  }
  return false;
}

// The text with backticks and quotes removed, and the spaces inside a quoted string held as one character, so a quoted argument such as
// "C:\My Repos\x" is one word when the text is split on spaces. A newline ends a quoted string here, so a stray quote in a comment
// changes the spaces of its own line only.
function flatten(command, checkTime = () => {}) {
  let flat = '';
  let quote = null;
  let count = 0;
  for (let i = 0; i < command.length; i += 1) {
    if ((++count & 4095) === 0) checkTime();
    const ch = command[i];
    if (ch === '`' && quote !== "'") {
      // An escaped character is text: an escaped quote neither opens nor closes a quoted string. A backtick in a single-quoted string is text.
      if (i + 1 < command.length) flat += command[i + 1];
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\n') {
        quote = null;
        flat += ch;
      } else flat += ch === ' ' || ch === '\t' ? '\u0001' : ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else flat += ch;
  }
  return flat;
}

// git or gh passes when it has no push or send-pack (git) or merge (gh) word, unless a name or subcommand is assembled from an expression.
function mayDeliver(command, checkTime = () => {}) {
  const flat = flatten(command, checkTime);
  const git = SIEVE_GIT.test(flat);
  const gh = SIEVE_GH.test(flat);
  if (!git && !gh) return false;
  if (assembledName(flat, checkTime)) return true;
  return (git && (SIEVE_PUSH.test(flat) || SIEVE_SEND_PACK.test(flat))) || (gh && SIEVE_MERGE.test(flat));
}

// The index of the ) that closes a $( whose code starts at from, or -1 when the code cannot be followed: it is not closed, or it holds
// a here-string (the text is then not read).
function closeOf(text, from, checkTime = () => {}) {
  let depth = 1;
  let count = 0;
  for (let i = from; i < text.length; i += 1) {
    if ((++count & 4095) === 0) checkTime();
    const ch = text[i];
    if (ch === '`') i += 1;
    else if (ch === '@' && (text[i + 1] === "'" || text[i + 1] === '"')) return -1;
    else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return -1;
      i = end;
    } else if (ch === '"') {
      const end = closeOfString(text, i + 1, checkTime);
      if (end === -1) return -1;
      i = end;
    } else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// The index of the " that closes a double-quoted string whose text starts at from; a $( inside it is followed by closeOf.
function closeOfString(text, from, checkTime = () => {}) {
  let count = 0;
  for (let i = from; i < text.length; i += 1) {
    if ((++count & 4095) === 0) checkTime();
    const ch = text[i];
    if (ch === '`') i += 1;
    else if (ch === '"') return i;
    else if (ch === '$' && text[i + 1] === '(') {
      const end = closeOf(text, i + 2, checkTime);
      if (end === -1) return -1;
      i = end;
    }
  }
  return -1;
}

// The commands of each $(...) in the text of a double-quoted or here-double string, read as commands one level down: a cd inside
// them leaves the directory of the commands after them unknown. why is set when a $(...) cannot be followed to its end or is not readable.
function substitutionCommands(text, depth, checkTime) {
  const commands = [];
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if ((++count & 4095) === 0) checkTime();
    if (text[i] === '`') i += 1;
    else if (text[i] === '$' && text[i + 1] === '(') {
      const end = closeOf(text, i + 2, checkTime);
      if (end === -1) return { commands, why: 'a $( that is not closed, or holds a here-string' };
      const nested = readCommands(text.slice(i + 2, end), depth + 1, checkTime);
      if (nested.why) return { commands, why: nested.why };
      commands.push(...nested.commands);
      i = end;
    }
  }
  return { commands, why: '' };
}

// The simple commands of a text, in order: { words, opener, depth }. A word is { text, literal }; literal means its text is fixed
// (no $, backtick, @ or quote expansion). opener is what the command follows (a separator, '=', '&', '(' or '{', or null); depth is the
// number of ( and { the command is inside, counted from depth0. Returns { commands, why }: why is the reason the text is not read (a
// string or here-string that is not closed, a .NET call that starts a process or runs a text, a ${ that is not closed), or '' when it is.
// checkTime() is called per segment and every 4096 steps of the scans; it may throw to end a reading that takes too long.
function readCommands(command, depth0, checkTime = () => {}) {
  const commands = [];
  let words = [];
  let word = null;
  let opener = null;
  let depth = depth0;
  // The open ( and { and @{ (hash) blocks, innermost last: a ; or a new line inside a hash literal starts a key and its value.
  const blocks = [];
  let redirect = false;
  let why = '';
  const fail = (reason) => {
    if (!why) why = reason;
  };
  const endWord = () => {
    if (word === null) return;
    if (redirect) redirect = false;
    else words.push(word);
    word = null;
  };
  const endCommand = (next) => {
    endWord();
    // group: a ( opens right after this command, so its last word takes a group as its argument (Invoke-Expression ("git push")).
    if (words.length > 0) commands.push({ words, opener, depth, group: next === '(' });
    words = [];
    opener = next === ';' && blocks[blocks.length - 1] === 'hash' ? '{' : next;
  };
  const addText = (text, literal, quoted = false) => {
    if (word === null) word = { text: '', literal: true, quotes: [] };
    // quotes: the index in the word text where each quoted text starts.
    if (quoted) word.quotes.push(word.text.length);
    word.text += text;
    word.literal = word.literal && literal;
  };
  const nested = (text) => {
    const found = substitutionCommands(text, depth, checkTime);
    commands.push(...found.commands);
    fail(found.why);
  };
  for (const seg of tokenizePowerShell(command, false, false, checkTime)) {
    checkTime();
    if (seg.kind === 'comment') continue;
    if (!seg.closed) fail('a string or here-string that is not closed');
    if (seg.kind === 'single') addText(seg.text.slice(1, -1).replace(/''/g, "'"), true, true);
    else if (seg.kind === 'double') {
      const inner = seg.text.slice(1, -1);
      addText(inner, !/[$`]/.test(inner), true);
      nested(seg.text);
    } else if (seg.kind === 'here-single') addText(seg.text, false, true);
    else if (seg.kind === 'here-double') {
      addText(seg.text, false, true);
      nested(seg.text);
    }
    if (seg.kind !== 'code') continue;
    const text = seg.text;
    if (DOTNET_RUN.test(text) || DOTNET_METHOD.test(text)) fail('a .NET call that starts a process or runs a text');
    for (let i = 0; i < text.length; i += 1) {
      if ((i & 4095) === 0) checkTime();
      const ch = text[i];
      if (ch === '`') {
        // A backtick before a line end continues the line; any other backtick escapes the next character, which is then not literal.
        if (text[i + 1] === '\n') i += 1;
        else if (text[i + 1] === '\r' && text[i + 2] === '\n') i += 2;
        else {
          addText(text[i + 1] ?? '', LITERAL_CHAR.test(text[i + 1] ?? ''));
          i += 1;
        }
      } else if (ch === '$' && text[i + 1] === '{') {
        // ${name} is one variable name, not a block: its braces belong to the word.
        const end = text.indexOf('}', i + 2);
        if (end === -1) {
          fail('a ${ that is not closed');
          break;
        }
        addText(text.slice(i, end + 1), false);
        i = end;
      } else if (ch === ' ' || ch === '\t' || ch === '\r') endWord();
      else if (ch === '\n') endCommand(';');
      else if (ch === '>' || ch === '<') {
        // A stream number before a redirection (2>, 3>) is part of the redirection, not an argument.
        if (word !== null && /^\d+$/.test(word.text)) word = null;
        endWord();
        redirect = true;
      } else if (ch === '&' && (text[i - 1] === '>' || text[i - 1] === '<')) {
        // The & of a redirection such as 2>&1 is part of the redirection.
      } else if (ch === '&' && /^\s*\(/.test(text.slice(i + 1))) {
        // & (expression): the name of the command is an expression the reader cannot place. The next ( ends this command as its name.
        endCommand(ch);
        words.push({ text: '(', literal: false });
      } else if (SEPARATORS.has(ch)) endCommand(ch);
      else if (OPENERS.has(ch)) {
        endCommand(ch);
        blocks.push(ch === '{' && text[i - 1] === '@' ? 'hash' : ch);
        depth += 1;
      } else if (CLOSERS.has(ch)) {
        endCommand(ch);
        blocks.pop();
        depth = Math.max(0, depth - 1);
      } else addText(ch, LITERAL_CHAR.test(ch));
    }
  }
  endCommand(null);
  return { commands, why };
}

// The right side of an assignment, as words: the words after its operator. The left side (a variable, a cast and a variable, a
// property, an index, ${name}) is not read. null when the words are not an assignment. In a hash literal, @{ key = value }, the literal
// key is followed by = and the value is a command, as the right side of an assignment is.
function assignedRight(words, opener) {
  const [head, ...args] = words;
  if (head.literal) return opener === '{' && args[0]?.text === '=' ? unlessQuoted(args[1], args.slice(1)) : null;
  const eq = head.text.indexOf('=');
  if (eq !== -1) {
    // $name=value (no space): the value follows the =.
    const rest = head.text.slice(eq + 1);
    if (rest === '') return unlessQuoted(args[0], args);
    if (startsQuoted(head, eq + 1)) return [];
    return [{ text: rest, literal: isLiteral(rest) }, ...args];
  }
  const at = args.findIndex((word) => ASSIGN_OP.test(word.text));
  if (at === -1) return null;
  const rest = args[at].text.replace(ASSIGN_OP, '');
  if (rest === '') return unlessQuoted(args[at + 1], args.slice(at + 1));
  if (startsQuoted(args[at], args[at].text.length - rest.length)) return [];
  return [{ text: rest, literal: isLiteral(rest) }, ...args.slice(at + 1)];
}

// Whether the word has a quoted text that starts at index i of its text.
function startsQuoted(word, i) {
  return word.quotes?.includes(i) === true;
}

// A right side whose first word is a quoted text is a value, as $s = 'sh' and $p = "C:\Program Files\Git" are: nothing on it is read.
// A quoted part inside a call name (g"it" push) is not a value: the call is read.
function unlessQuoted(first, right) {
  return first && startsQuoted(first, 0) ? [] : right;
}

// The directory a literal path names, from base; null when the path is not literal or base is unknown.
function literalDir(word, base) {
  if (!word || !word.literal) return null;
  if (word.text === '~' || word.text.startsWith('~/') || word.text.startsWith('~\\')) return resolve(homedir(), word.text.slice(2));
  if (isAbsolute(word.text)) return resolve(word.text);
  return base === null ? null : resolve(base, word.text);
}

// The git call of one command: the directory it runs in and its subcommand. -C names a directory, -c takes a value, and a flag that
// moves the repository (--git-dir, --work-tree) leaves the directory unknown.
function gitCall(args, dir) {
  let at = 0;
  let where = dir;
  while (at < args.length && args[at].text.startsWith('-')) {
    const flag = args[at].text;
    if (flag === '-C') {
      where = literalDir(args[at + 1], where);
      at += 2;
    } else if (flag === '-c') at += 2;
    else if (flag.startsWith('--git-dir') || flag.startsWith('--work-tree')) {
      where = null;
      at += flag.includes('=') ? 1 : 2;
    } else at += 1;
  }
  return { dir: where, sub: args[at] ?? null, rest: args.slice(at + 1) };
}

// Whether a git subcommand with its words (rest) moves HEAD: the same rules as movesHead in git-guardrails.mjs. symbolic-ref sets or deletes
// a ref when it has two operands or -d; with one name it only reads (symbolic-ref --short HEAD). fetch moves it with --update-head-ok.
function movesHeadOf(sub, rest) {
  if (GIT_HEAD.has(sub)) return true;
  if (sub === 'symbolic-ref') {
    return rest.some((word) => word.text === '-d' || word.text === '--delete') || rest.filter((word) => !word.text.startsWith('-')).length >= 2;
  }
  return sub === 'fetch' && rest.some((word) => fetchMovesHead(word.text));
}

// The fetch words that move the branch HEAD names: the same as fetchMovesHead in git-guardrails.mjs (-u in a cluster of short options, --update-head-ok
// and any prefix of it from --update-h on).
function fetchMovesHead(text) {
  return /^-[^-]*u/.test(text) || (text.startsWith('--update-h') && '--update-head-ok'.startsWith(text));
}

// The gh call of one command: its top-level word, then its subcommand. Flags may stand before the subcommand (gh pr -R repo merge),
// and -R and --repo take a value.
function ghCall(args) {
  let at = 0;
  while (at < args.length && args[at].text.startsWith('-')) at += GH_VALUE_FLAGS.has(args[at].text) ? 2 : 1;
  const top = args[at] ?? null;
  const after = args.slice(at + 1);
  let k = 0;
  while (k < after.length && after[k].text.startsWith('-')) k += GH_VALUE_FLAGS.has(after[k].text) ? 2 : 1;
  return { top, sub: after[k] ?? null, rest: after.slice(k + 1) };
}

// Reads the words of one command into items: { kind: 'delivery', stage, dir } for a push or merge (dir null where the directory is not
// known), { kind: 'head' } for a move of HEAD, and { kind: 'unread', why } for a call the reader cannot place. A word that is not literal
// and starts no call is a value, and reads as nothing.
function readWords(words, opener, depth, state, items, group) {
  if (words.length === 0) return;
  const right = assignedRight(words, opener);
  if (right !== null) {
    // The right side of an assignment is a command: $o = git push, [string]$o = git push, $r.Output = git push, ${o} = git push.
    readWords(right, '=', depth, state, items, group);
    return;
  }
  const [head, ...args] = words;
  if (head.literal && head.text === '.') {
    // . name args runs the command like &: the name after the dot is the name of the call. A dot with no name (. ($tool)) is unread.
    if (args.length === 0) items.push({ kind: 'unread', why: 'a dot-call with no name' });
    else readWords(args, '&', depth, state, items, group);
    return;
  }
  if (!head.literal) {
    // A call through a name or an expression that is not literal (& $tool, & (Get-Command git)) may be any command: unread. Any other
    // such word is a value ($x.Count, $x -ne 0) and reads as nothing.
    if (opener === '&') items.push({ kind: 'unread', why: 'a call through a name or an expression that is not literal' });
    return;
  }
  const name = head.text.toLowerCase();
  if (RETURN_WORDS.has(name)) {
    // return and throw are followed by a command, read as one.
    readWords(args, opener, depth, state, items, group);
    return;
  }
  if (LOCATION_ALIAS.has(name)) {
    state.dir = literalDir({ text: LOCATION_ALIAS.get(name), literal: true }, state.dir);
    return;
  }
  const leaf = leafOf(head.text);
  if (ALIAS_MAKERS.has(leaf)) {
    items.push({ kind: 'unread', why: `an alias definition (${leaf}) that may name git or gh` });
    return;
  }
  if (EVALUATORS.has(leaf)) {
    // The text such a command runs is not read. It is unread when its arguments are not literal, name git or gh, take a group or a
    // pipeline; Start-Process notepad or cmd /c dir, with literal arguments that name neither, passes.
    const text = args.map((word) => word.text).join(' ');
    if (group || opener === '|' || args.some((word) => !word.literal) || SIEVE_GIT.test(text) || SIEVE_GH.test(text)) {
      items.push({ kind: 'unread', why: `${leaf} runs a text or starts a process` });
    }
    return;
  }
  if (LOCATION.has(leaf)) {
    // A change inside a block or after a pipe may not hold for the checks that follow: the directory is then unknown.
    if (depth > 0 || opener === '|') state.dir = null;
    else if (args.length === 1 && !args[0].text.startsWith('-')) state.dir = literalDir(args[0], state.dir);
    else if (args.length === 2 && LOCATION_PATH.has(args[0].text.toLowerCase())) state.dir = literalDir(args[1], state.dir);
    else state.dir = null;
    return;
  }
  if (LEAVE.has(leaf)) {
    state.dir = null;
    return;
  }
  if (leaf === 'git') {
    // A git with no literal subcommand is unread: its arguments may sit in a group (git ($sub)) that this reader does not join to it.
    const call = gitCall(args, state.dir);
    if (!call.sub || !call.sub.literal) {
      items.push({ kind: 'unread', why: 'a git call with no literal subcommand' });
      return;
    }
    const sub = call.sub.text.toLowerCase();
    if (sub === 'push') {
      const dry = call.rest.some((word) => word.text === '--dry-run' || word.text === '-n');
      if (!dry) items.push({ kind: 'delivery', stage: 'push', dir: call.dir });
    } else if (movesHeadOf(sub, call.rest)) items.push({ kind: 'head' });
    else if (!GIT_KNOWN.has(sub)) items.push({ kind: 'unread', why: `git ${call.sub.text} may be an alias of push` });
    return;
  }
  if (leaf === 'gh') {
    const call = ghCall(args);
    if (!call.top || !call.top.literal) {
      items.push({ kind: 'unread', why: 'a gh call with no literal subcommand' });
      return;
    }
    const top = call.top.text.toLowerCase();
    if (top === 'pr') {
      if (!call.sub || !call.sub.literal) {
        items.push({ kind: 'unread', why: 'a gh pr call with no literal subcommand' });
        return;
      }
      const action = call.sub.text.toLowerCase();
      if (action === 'merge') items.push({ kind: 'delivery', stage: 'merge', dir: state.dir });
      else if (action === 'checkout') items.push({ kind: 'head' });
    } else if (!GH_KNOWN.has(top)) items.push({ kind: 'unread', why: `gh ${call.top.text} may be an alias of pr merge` });
  }
}

// The parameter a typed name stands for: its unambiguous prefix (-c for -Command), or the first full name listed when several match.
function paramOf(typed, full) {
  return full.find((name) => typed.length >= 2 && name.startsWith(typed)) ?? null;
}

// A switch of an evaluator's call: a dash, a doubled dash, a slash or an en or em dash, then a name. A value after a colon is part of the
// switch (-Command:'git push'). null for a positional word.
function switchOf(text) {
  const m = /^(?:--|[-\u2013\u2014\/])([a-z][\w-]*)(?::([\s\S]*))?$/i.exec(text);
  return m ? { name: `-${m[1].toLowerCase()}`, value: m[2] } : null;
}

// One run of the text: the value (when given) and the words from index from on, joined with spaces. Nothing is added for an empty text.
function pushText(first, words, from, shell, dir, runs) {
  const text = [first, ...words.slice(from).map((word) => word.text)].filter((part) => part !== undefined && part !== '').join(' ');
  if (text !== '') runs.push({ kind: 'text', shell, text, dir });
}

function pushSuffixes(words, shell, dir, runs) {
  for (let at = 0; at < words.length; at++) pushText(undefined, words, at, shell, dir, runs);
}

// Invoke-Expression: the text is its -Command value, or else the positional words.
function iexRuns(words, dir, runs) {
  for (let i = 0; i < words.length; i++) {
    const sw = switchOf(words[i].text);
    if (sw && paramOf(sw.name, ['-command']) === '-command') {
      pushText(sw.value, words, i + 1, 'powershell', dir, runs);
      return;
    }
  }
  pushText(undefined, words, 0, 'powershell', dir, runs);
}

// powershell and pwsh: the text is the words after -Command (from its value on). -EncodedCommand is a text the guard does not read, so it is
// unread. -File runs a script, whose arguments are data. Without -Command or -File the words from the first positional word on are the text.
const PWSH_PARAMS = ['-encodedcommand', '-command', '-file', '-executionpolicy', '-windowstyle', '-workingdirectory', '-inputformat', '-outputformat', '-configurationname', '-settingsfile', '-version'];
const PWSH_VALUE_PARAMS = new Set(PWSH_PARAMS.slice(3));
// The short names of -EncodedCommand that are not its prefix (-ec is not: the prefix of -EncodedCommand is -en).
const PWSH_ENCODED_SHORT = new Set(['-ec', '-enc']);
function pwshRuns(leaf, words, dir, runs) {
  let i = 0;
  for (; i < words.length; i++) {
    const sw = switchOf(words[i].text);
    if (!sw) break;
    const name = paramOf(sw.name, PWSH_PARAMS);
    if (name === '-encodedcommand' || PWSH_ENCODED_SHORT.has(sw.name)) {
      runs.push({ kind: 'unread', why: `${leaf} -EncodedCommand runs a text the guard does not read` });
      return;
    }
    if (name === '-file') return;
    if (name === '-workingdirectory') {
      const value = sw.value !== undefined ? { text: sw.value, literal: words[i].literal } : words[i + 1];
      if (sw.value === undefined) i += 1;
      dir = literalDir(value, dir);
      continue;
    }
    if (name === '-command') {
      pushText(sw.value, words, i + 1, 'powershell', dir, runs);
      return;
    }
    if (name !== null && PWSH_VALUE_PARAMS.has(name) && sw.value === undefined) i += 1;
  }
  pushSuffixes(words.slice(i), 'powershell', dir, runs);
}

// cmd: the text is the words after /c, /k or /r, which may be glued to other switches (/d/c) or to the text (/c"git push").
const CMD_SWITCH = /^((?:\/[a-z](?=\/))*)\/([ckr])([\s\S]*)$/i;
// cmd runs the command after its prefixes: @ (hides the echo), ( (a group), call, start with its switches (a quoted title and /d with its
// directory come first), and an if test (if [/i] [not] exist|defined|errorlevel X, or A==B, A equ B) before the command.
const CMD_COMPARE = new Set(['==', 'equ', 'neq', 'lss', 'leq', 'gtr', 'geq']);
function cmdCommandStart(tail) {
  let k = 0;
  const textAt = (at) => tail[at]?.text.toLowerCase();
  while (k < tail.length) {
    const w = textAt(k);
    if (w === '') k += 1;
    else if (w.startsWith('@') || w.startsWith('(')) tail[k] = { text: tail[k].text.slice(1), literal: tail[k].literal };
    else if (w === 'call') k += 1;
    else if (w === 'start') {
      k += 1;
      if (tail[k]?.quotes?.length > 0 && !tail[k].text.startsWith('/')) k += 1;
      while (k < tail.length && /^\/[a-z]+$/.test(textAt(k))) k += textAt(k) === '/d' ? 2 : 1;
    } else if (w === 'if') {
      k += 1;
      if (textAt(k) === '/i') k += 1;
      if (textAt(k) === 'not') k += 1;
      const c = textAt(k);
      if (c === 'exist' || c === 'defined' || c === 'errorlevel') k += 2;
      else if (c !== undefined && c.includes('==')) k += 1;
      else if (CMD_COMPARE.has(textAt(k + 1))) k += 3;
      else return k;
    } else return k;
  }
  return k;
}
function cmdRuns(words, dir, runs) {
  for (let i = 0; i < words.length; i++) {
    const m = CMD_SWITCH.exec(words[i].text);
    if (m) {
      const tail = [{ text: m[3], literal: words[i].literal }, ...words.slice(i + 1)];
      pushText(undefined, tail, cmdCommandStart(tail), 'sh', dir, runs);
      return;
    }
  }
}

// Start-Process, saps and start: the text is FilePath then ArgumentList, each named or positional, in any order. A value of ArgumentList
// may start with a dash; a list of values is split at its commas.
const START_SWITCHES = ['-wait', '-passthru', '-nonewwindow', '-loaduserprofile', '-useshellexecute'];
const START_PARAMS = ['-filepath', '-argumentlist', '-args', '-workingdirectory', '-verb', '-windowstyle', '-redirectstandardoutput', '-redirectstandarderror', '-redirectstandardinput', '-credential', ...START_SWITCHES];
// The words of a Start-Process call in groups: a comma joins the words around it into one array (reset, --hard and 'reset','--hard' are each
// one group). A one-word group that names a parameter is that parameter; any other group is a positional value or the array of a value.
function argumentGroups(words) {
  const groups = [];
  let prev = null;
  for (const word of words) {
    const parts = word.text.split(',').filter((text) => text !== '').map((text) => ({ text, literal: word.literal }));
    const joined = prev !== null && groups.length > 0 && (prev.text.endsWith(',') || word.text.startsWith(','));
    if (joined) groups[groups.length - 1].push(...parts);
    else if (parts.length > 0) groups.push(parts);
    prev = word;
  }
  return groups;
}
function startRuns(words, dir, runs) {
  let file;
  let at = dir;
  const list = [];
  const groups = argumentGroups(words);
  for (let g = 0; g < groups.length; g++) {
    const parts = groups[g];
    const sw = switchOf(parts[0].text);
    if (sw === null || (parts.length > 1 && sw.value === undefined)) {
      if (file === undefined && parts.length === 1) file = parts[0].text;
      else list.push(...parts.map((part) => part.text));
      continue;
    }
    const name = paramOf(sw.name, START_PARAMS);
    if (name === null || START_SWITCHES.includes(name)) continue;
    let value;
    if (sw.value !== undefined) value = [{ text: sw.value, literal: parts[0].literal }, ...parts.slice(1)];
    else {
      g += 1;
      value = groups[g] ?? [];
    }
    if (name === '-filepath') {
      if (file !== undefined) list.push(file);
      file = value[0]?.text;
      list.push(...value.slice(1).map((part) => part.text));
    } else if (name === '-argumentlist' || name === '-args') list.push(...value.map((part) => part.text));
    else if (name === '-workingdirectory') at = value.length === 1 ? literalDir(value[0], dir) : null;
  }
  const text = [file, ...list].filter((part) => part !== undefined && part !== '').join(' ');
  if (text !== '') runs.push({ kind: 'text', shell: 'sh', text, dir: at });
}

// The text of each evaluator call: its own words are read by the rule of the evaluator; any other evaluator runs the words from each
// position on as shell text.
function callRuns(leaf, words, dir, runs) {
  if (leaf === 'iex' || leaf === 'invoke-expression') iexRuns(words, dir, runs);
  else if (leaf === 'powershell' || leaf === 'pwsh') pwshRuns(leaf, words, dir, runs);
  else if (leaf === 'cmd') cmdRuns(words, dir, runs);
  else if (leaf === 'start' || leaf === 'saps' || leaf === 'start-process') startRuns(words, dir, runs);
  else pushSuffixes(words, 'sh', dir, runs);
}

// The evaluators that run their piped input as a script: the input is the text before the pipe.
const STDIN_SHELL = new Map([['iex', 'powershell'], ['invoke-expression', 'powershell'], ['pwsh', 'powershell'], ['powershell', 'powershell'], ['bash', 'sh'], ['sh', 'sh']]);

// The texts the evaluator commands of a PowerShell command run, for the guard (git-guardrails.mjs), which uses the EVALUATORS list above.
// A run is { kind: 'text', shell, text, dir }: shell is 'powershell' for a PowerShell text and 'sh' for a shell or cmd text; dir is the
// directory the call runs in (the directory the command sets with Set-Location, cd or Pop-Location before it), null when unknown.
// A run is { kind: 'unread', why } only for -EncodedCommand. A text that is not literal (a variable, a group) is read as the Bash guard reads
// bash -c "$X": it passes. The run has no text when the call takes its text from a group or from a pipe that is not a here-string.
export function evaluatedTexts(command, cwd, checkTime = () => {}) {
  const runs = [];
  const state = { dir: cwd };
  let upstream = null;
  for (const { words, opener, depth, group } of readCommands(command, 0, checkTime).commands) {
    checkTime();
    evaluatedRuns(words, opener, group, state.dir, runs, opener === '|' ? upstream : null);
    readWords(words, opener, depth, state, [], group);
    upstream = words.map((word) => word.text).join(' ').replace(/^@['"]\s*|\s*['"]@$/g, '');
  }
  return runs;
}

// The runs of one command. piped is the text before a pipe into the command, or null.
function evaluatedRuns(words, opener, group, dir, runs, piped) {
  if (words.length === 0) return;
  const right = assignedRight(words, opener);
  if (right !== null) {
    evaluatedRuns(right, '=', group, dir, runs, piped);
    return;
  }
  const [head, ...args] = words;
  if (head.literal && head.text === '.') {
    if (args.length > 0) evaluatedRuns(args, '&', group, dir, runs, piped);
    return;
  }
  if (!head.literal) return;
  if (RETURN_WORDS.has(head.text.toLowerCase())) {
    evaluatedRuns(args, opener, group, dir, runs, piped);
    return;
  }
  const leaf = leafOf(head.text);
  // A group after the evaluator (Invoke-Expression ("git push")) is an expression the guard does not read.
  if (!EVALUATORS.has(leaf) || group) return;
  if (piped && STDIN_SHELL.has(leaf) && pipedIsRead(leaf, args)) runs.push({ kind: 'text', shell: STDIN_SHELL.get(leaf), text: piped, dir });
  callRuns(leaf, args, dir, runs);
}

// Whether the text piped into an evaluator is read. pwsh and powershell with -File run a script and read no input, except -File - (the script
// from stdin); with -Command the input is read as the text.
function pipedIsRead(leaf, args) {
  if (leaf !== 'pwsh' && leaf !== 'powershell') return true;
  for (let i = 0; i < args.length; i++) {
    const sw = switchOf(args[i].text);
    if (!sw) break;
    const name = paramOf(sw.name, PWSH_PARAMS);
    if (name === '-file') return (sw.value ?? args[i + 1]?.text) === '-';
    if (name === '-command') return true;
    if (name !== null && PWSH_VALUE_PARAMS.has(name) && sw.value === undefined) i += 1;
  }
  return true;
}

// The checks of a PowerShell command for the hook: { checks, headMoves }. A check is { stage, dir, targetUncertain, unread, why }; headMoves
// says that a move of HEAD comes before a push or merge in the same call (the hook refuses such a call, as the Bash guard does).
// A text the sieve passes has no checks. A text the reader cannot read at all is one unread check, in the directory of the hook payload.
export function powershellDelivery(command, cwd, checkTime = () => {}) {
  if (!mayDeliver(command, checkTime)) return { checks: [], headMoves: false };
  const read = readCommands(command, 0, checkTime);
  if (read.why) {
    return { checks: [{ stage: 'push', dir: cwd, targetUncertain: false, unread: true, why: read.why }], headMoves: false };
  }
  const items = [];
  const state = { dir: cwd };
  for (const cmd of read.commands) {
    checkTime();
    readWords(cmd.words, cmd.opener, cmd.depth, state, items, cmd.group);
  }
  const checks = items
    .filter((item) => item.kind !== 'head')
    .map((item) => (item.kind === 'unread'
      ? { stage: 'push', dir: cwd, targetUncertain: false, unread: true, why: item.why }
      : { stage: item.stage, dir: item.dir ?? cwd, targetUncertain: item.dir === null, unread: false }));
  const first = items.findIndex((item) => item.kind === 'head');
  const headMoves = first !== -1 && items.slice(first + 1).some((item) => item.kind !== 'head');
  return { checks, headMoves };
}
