// The pushes and merges of a PowerShell command, read for the delivery check (scripts/delivery-check-hook.mjs). The Bash reader
// (git-guardrails.mjs) reads Bash text only; this one reads the PowerShell tool text with the PowerShell tokenizer of
// shell-parse.mjs, the same one shell-checks.mjs uses.
//
// The reader is conservative about a call that may be a push or a merge. A call it cannot place is 'unread', and the hook refuses
// the call: a call through a name that is not literal (& $tool, & (Get-Command git)); a dot-call with no name; a command that runs a
// text or starts a process (Invoke-Expression, Start-Process, powershell, cmd, ...), whose text is not read; an alias definition
// (Set-Alias, New-Alias, sal, nal); a .NET call that starts a process or runs a text ([Diagnostics.Process]::Start,
// [scriptblock]::Create, .Start(), .Invoke()); a git or gh call with no literal subcommand; a git or gh subcommand that is not known
// to be harmless (it may be an alias of push or merge); and a text the tokenizer cannot close.
// A value is not a call: $x.Count, $x -ne 0, $x in $y and the text of an assignment are read as values, and a $(...) inside "..." or
// @"..."@ is read as a command of its own. A script run by its path (.\deploy.ps1) is not read, as the Bash guard does not read ./script.sh.

import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { tokenizePowerShell } from './shell-parse.mjs';

// A .NET call that runs a process or a text as code: a static member of these types, or a method that starts or runs something.
// Only code is checked for these, so the same text inside a string is not a call.
const DOTNET_RUN = /\[\s*(?:[\p{L}\p{N}_.]*\.)?(?:Process|ProcessStartInfo|PowerShell|ScriptBlock|Assembly|Activator)\s*\]\s*::/iu;
const DOTNET_METHOD = /\.(?:Start|Invoke|InvokeScript|Run|Exec|Execute|Create)\w*\s*\(/i;
// Commands that run a text as code or start a process from one: their text is not read, so the call is unread.
const EVALUATORS = new Set([
  'invoke-expression', 'iex', 'invoke-command', 'icm', 'start-process', 'saps', 'start', 'start-job', 'sajb', 'cmd', 'bash', 'sh',
  'wsl', 'powershell', 'pwsh', 'sudo', 'runas', 'env', 'wt', 'wscript', 'cscript', 'mshta', 'rundll32',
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
// Same list as HEAD_MOVES in git-guardrails.mjs: subcommands that move HEAD before a push or merge in one call.
const GIT_HEAD = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'pull', 'reset', 'checkout', 'switch']);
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

const SEPARATORS = new Set([';', '|', '&', ',']);
const OPENERS = new Set(['(', '{']);
const CLOSERS = new Set([')', '}']);
// The characters a literal word is made of: names, paths, options, a leading ~ and a drive colon.
const LITERAL_CHAR = /[\p{L}\p{N}_.\-:\\/~]/u;
// $name=value (no space) and $name+=value: the value is a command.
const ASSIGNED_HEAD = /^\$[\p{L}\p{N}_:]+(?:[+\-*/%]|\?\?)?=/u;
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '??=']);
const VARIABLE = /^\$[\p{L}\p{N}_:]+$/u;

function isLiteral(text) {
  return [...text].every((ch) => LITERAL_CHAR.test(ch));
}

// The name of a command or a path word, in lower case: the last path segment without .exe (C:\tools\git.exe is git).
function leafOf(text) {
  return text.toLowerCase().split(/[\\/]/).pop().replace(/\.exe$/, '');
}

// The index of the ) that closes a $( whose code starts at from, or -1 when the code cannot be followed: it is not closed, or it holds
// a here-string (the text is then not read).
function closeOf(text, from) {
  let depth = 1;
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '`') i += 1;
    else if (ch === '@' && (text[i + 1] === "'" || text[i + 1] === '"')) return -1;
    else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return -1;
      i = end;
    } else if (ch === '"') {
      const end = closeOfString(text, i + 1);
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
function closeOfString(text, from) {
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '`') i += 1;
    else if (ch === '"') return i;
    else if (ch === '$' && text[i + 1] === '(') {
      const end = closeOf(text, i + 2);
      if (end === -1) return -1;
      i = end;
    }
  }
  return -1;
}

// The commands of each $(...) in the text of a double-quoted or here-double string, read as commands one level down: a cd inside
// them leaves the directory of the commands after them unknown. Null when a $(...) cannot be followed to its end or is not readable.
function substitutionCommands(text, depth) {
  const commands = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') i += 1;
    else if (text[i] === '$' && text[i + 1] === '(') {
      const end = closeOf(text, i + 2);
      if (end === -1) return null;
      const nested = readCommands(text.slice(i + 2, end), depth + 1);
      if (nested === null) return null;
      commands.push(...nested);
      i = end;
    }
  }
  return commands;
}

// The simple commands of a text, in order: { words, opener, depth }. A word is { text, literal }; literal means its text is fixed
// (no $, backtick, @ or quote expansion). opener is what the command follows (a separator, '=', '&', or null); depth is the number of
// ( and { the command is inside, counted from depth0. Returns null when the text is not read: a string or here-string is not closed,
// or the code holds a .NET call that starts a process or runs a text.
function readCommands(command, depth0) {
  const commands = [];
  let words = [];
  let word = null;
  let opener = null;
  let depth = depth0;
  let redirect = false;
  let broken = false;
  const endWord = () => {
    if (word === null) return;
    if (redirect) redirect = false;
    else words.push(word);
    word = null;
  };
  const endCommand = (next) => {
    endWord();
    if (words.length > 0) commands.push({ words, opener, depth });
    words = [];
    opener = next;
  };
  const addText = (text, literal) => {
    if (word === null) word = { text: '', literal: true };
    word.text += text;
    word.literal = word.literal && literal;
  };
  for (const seg of tokenizePowerShell(command)) {
    if (seg.kind === 'comment') continue;
    if (!seg.closed) broken = true;
    if (seg.kind === 'single') addText(seg.text.slice(1, -1).replace(/''/g, "'"), true);
    else if (seg.kind === 'double') {
      const inner = seg.text.slice(1, -1);
      addText(inner, !/[$`]/.test(inner));
      const nested = substitutionCommands(seg.text, depth);
      if (nested === null) broken = true;
      else commands.push(...nested);
    } else if (seg.kind === 'here-single') addText(seg.text, false);
    else if (seg.kind === 'here-double') {
      addText(seg.text, false);
      const nested = substitutionCommands(seg.text, depth);
      if (nested === null) broken = true;
      else commands.push(...nested);
    }
    if (seg.kind !== 'code') continue;
    const text = seg.text;
    if (DOTNET_RUN.test(text) || DOTNET_METHOD.test(text)) broken = true;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '`') {
        // A backtick before a line end continues the line; any other backtick escapes the next character, which is then not literal.
        if (text[i + 1] === '\n') i += 1;
        else if (text[i + 1] === '\r' && text[i + 2] === '\n') i += 2;
        else {
          addText(text[i + 1] ?? '', false);
          i += 1;
        }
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
        depth += 1;
      } else if (CLOSERS.has(ch)) {
        endCommand(ch);
        depth = Math.max(0, depth - 1);
      } else addText(ch, LITERAL_CHAR.test(ch));
    }
  }
  endCommand(null);
  return broken ? null : commands;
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
// known), { kind: 'head' } for a move of HEAD, and { kind: 'unread' } for a call the reader cannot place. A word that is not literal and
// starts no call is a value, and reads as nothing.
function readWords(words, opener, depth, state, items) {
  if (words.length === 0) return;
  const [head, ...args] = words;
  if (ASSIGNED_HEAD.test(head.text)) {
    // $name=value (no space): the value is a command, read as one.
    const value = head.text.slice(head.text.indexOf('=') + 1);
    const rest = value === '' ? args : [{ text: value, literal: isLiteral(value) }, ...args];
    return readWords(rest, '=', depth, state, items);
  }
  if (VARIABLE.test(head.text) && args[0] && ASSIGN_OPS.has(args[0].text)) {
    // $name = value: the value is a command, read as one.
    return readWords(args.slice(1), '=', depth, state, items);
  }
  if (head.literal && head.text === '.') {
    // . name args runs the command like &: the name after the dot is the name of the call. A dot with no name (. ($tool)) is unread.
    if (args.length === 0) items.push({ kind: 'unread' });
    else readWords(args, '&', depth, state, items);
    return;
  }
  if (!head.literal) {
    // A call through a name that is not literal (& $tool) may be any command: unread. Any other such word is a value ($x.Count, $x -ne 0).
    if (opener === '&') items.push({ kind: 'unread' });
    return;
  }
  const name = head.text.toLowerCase();
  if (LOCATION_ALIAS.has(name)) {
    state.dir = literalDir({ text: LOCATION_ALIAS.get(name), literal: true }, state.dir);
    return;
  }
  const leaf = leafOf(head.text);
  if (EVALUATORS.has(leaf) || ALIAS_MAKERS.has(leaf)) {
    items.push({ kind: 'unread' });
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
      items.push({ kind: 'unread' });
      return;
    }
    const sub = call.sub.text.toLowerCase();
    if (sub === 'push') {
      const dry = call.rest.some((word) => word.text === '--dry-run' || word.text === '-n');
      if (!dry) items.push({ kind: 'delivery', stage: 'push', dir: call.dir });
    } else if (GIT_HEAD.has(sub)) items.push({ kind: 'head' });
    else if (!GIT_KNOWN.has(sub)) items.push({ kind: 'unread' });
    return;
  }
  if (leaf === 'gh') {
    const call = ghCall(args);
    if (!call.top || !call.top.literal) {
      items.push({ kind: 'unread' });
      return;
    }
    const top = call.top.text.toLowerCase();
    if (top === 'pr') {
      if (!call.sub || !call.sub.literal) {
        items.push({ kind: 'unread' });
        return;
      }
      const action = call.sub.text.toLowerCase();
      if (action === 'merge') items.push({ kind: 'delivery', stage: 'merge', dir: state.dir });
      else if (action === 'checkout') items.push({ kind: 'head' });
    } else if (!GH_KNOWN.has(top)) items.push({ kind: 'unread' });
  }
}

// The checks of a PowerShell command for the hook: { checks, headMoves }. A check is { stage, dir, targetUncertain, unread }; headMoves
// says that a move of HEAD comes before a push or merge in the same call (the hook refuses such a call, as the Bash guard does).
// A command the reader cannot read at all is one unread check, in the directory of the hook payload.
export function powershellDelivery(command, cwd) {
  const unreadCall = { checks: [{ stage: 'push', dir: cwd, targetUncertain: false, unread: true }], headMoves: false };
  const commands = readCommands(command, 0);
  if (commands === null) return unreadCall;
  const items = [];
  const state = { dir: cwd };
  for (const cmd of commands) readWords(cmd.words, cmd.opener, cmd.depth, state, items);
  const checks = items
    .filter((item) => item.kind !== 'head')
    .map((item) => (item.kind === 'unread'
      ? { stage: 'push', dir: cwd, targetUncertain: false, unread: true }
      : { stage: item.stage, dir: item.dir ?? cwd, targetUncertain: item.dir === null, unread: false }));
  const first = items.findIndex((item) => item.kind === 'head');
  const headMoves = first !== -1 && items.slice(first + 1).some((item) => item.kind !== 'head');
  return { checks, headMoves };
}
